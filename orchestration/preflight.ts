import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Result } from "effect";
import type { resolveRun } from "./settings.ts";
import { binding, validateOrder } from "./route.ts";

type Snapshot = Result.Result.Success<ReturnType<typeof resolveRun>>;
type Manifest = {
  use?: string;
  mutates?: boolean;
  capabilities: readonly string[];
  checks?: readonly string[];
};
type Attempts = Readonly<Record<string, number>>;

/** Trusted current grants and inert component metadata scoped to this actor and run. */
export type Policy = {
  bindings: ReadonlyMap<string, Manifest>;
  capabilities: readonly string[];
  requiredChecks: readonly string[];
  maxAttempts: number;
  commands: readonly string[];
  roots: ReadonlyMap<string, string>;
  paths: ReadonlyMap<string, string>;
};

function allowedPath(name: string, policy: Policy) {
  const colon = name.indexOf(":");
  const root = policy.roots.get(name.slice(0, colon));
  const expected = policy.paths.get(name);
  if (!root || !expected || !isAbsolute(root)) return false;

  try {
    if (realpathSync(root) !== root) return false;

    const actual = realpathSync(resolve(root, name.slice(colon + 1)));
    const path = relative(root, actual);

    return actual === expected && !isAbsolute(path) && path !== ".." && !path.startsWith("../");
  } catch {
    return false;
  }
}

function validateSetup(run: Snapshot, policy: Policy) {
  const commands = list(run, "workspace.setup");

  if (
    commands.length &&
    (!allowed(run, policy, "setup") || JSON.stringify(commands) !== JSON.stringify(policy.commands))
  ) {
    return { reason: "UnauthorizedSetup", stage: "setup" };
  }

  for (const paths of Object.values(run.paths)) {
    for (const name of paths) {
      if (!allowedPath(name, policy)) return { reason: "DeniedPath", stage: "setup" };
    }
  }

  return null;
}

function list(run: Snapshot, key: string): readonly string[] {
  const value = run.values[key];

  return Array.isArray(value) ? value : [];
}

function allowed(run: Snapshot, policy: Policy, capability: string) {
  if (!policy.capabilities.includes(capability) || list(run, "denials").includes(capability))
    return false;

  return (
    !Object.hasOwn(run.values, "policies.permissions") ||
    list(run, "policies.permissions").includes(capability)
  );
}

function checkBinding(run: Snapshot, policy: Policy, key: string, stage: string) {
  const manifest = policy.bindings.get(key);
  const use = key.startsWith("harness:") ? run.values[`harnesses.${key.slice(8)}.use`] : undefined;
  if (!manifest || (use !== undefined && use !== manifest.use))
    return { reason: "UnknownBinding", stage };

  const denied = list(run, "denials");
  if (denied.includes(key) || (key.startsWith("tool:") && denied.includes(key.slice(5)))) {
    return { reason: "DeniedCapability", stage };
  }

  if (manifest.capabilities.some((capability) => !allowed(run, policy, capability))) {
    return { reason: "DeniedCapability", stage };
  }

  return null;
}

function validateApprovals(run: Snapshot) {
  const required = new Set([
    ...list(run, "policies.approvals"),
    ...(run.profile.orchestrator.approvals ?? []),
  ]);

  for (const approval of required) {
    const stage = run.profile.stages.find(
      (step) => "decision" in step && step.decision === approval && step.enabled !== false,
    );
    if (!stage) return { reason: "MissingApproval", stage: approval };
  }

  return null;
}

function validateChecks(run: Snapshot, policy: Policy) {
  const required = new Set([...policy.requiredChecks, ...list(run, "evaluation.checks")]);
  const human = run.values["evaluation.humanReview"] === true;
  if (human) required.add("review");

  const stages = run.profile.stages;
  const lastWrite = stages.findLastIndex((stage) => {
    const manifest = policy.bindings.get(binding(stage));

    return (
      stage.enabled !== false && (manifest?.mutates || manifest?.capabilities.includes("write"))
    );
  });

  for (const check of required) {
    let candidate = check;
    let satisfied = false;

    for (const [index, stage] of stages.entries()) {
      const manifest = policy.bindings.get(binding(stage));
      if (!manifest?.checks?.includes(check)) continue;

      candidate = stage.id;
      if (stage.enabled === false || index <= lastWrite) continue;
      if (human && check === "review" && !("decision" in stage)) continue;

      satisfied = true;
      break;
    }

    if (!satisfied) return { reason: "MandatoryCheck", stage: candidate };
  }

  return null;
}

function validateRequirements(run: Snapshot, policy: Policy) {
  for (const capability of list(run, "runtime.requiredCapabilities")) {
    if (!allowed(run, policy, capability)) return { reason: "DeniedCapability", stage: "runtime" };
  }

  for (const tool of list(run, "tools.required")) {
    const issue = checkBinding(run, policy, `tool:${tool}`, "tools");
    if (issue) return issue;
  }

  return null;
}

function validateStages(run: Snapshot, policy: Policy, attempts: Attempts) {
  const { orchestrator, stages } = run.profile;
  if (!stages.some((stage) => stage.enabled !== false))
    return { reason: "EmptyRoute", stage: "orchestrator" };

  const configured = run.values["recovery.attempts"];
  const ceiling = Math.min(
    policy.maxAttempts,
    typeof configured === "number" ? configured : Infinity,
  );
  const limit = orchestrator.maxAttempts ?? 1;

  if (!Number.isSafeInteger(policy.maxAttempts) || limit > ceiling)
    return { reason: "RetryLimit", stage: "orchestrator" };

  for (const stage of stages) {
    if (stage.enabled === false) continue;

    const max = stage.maxAttempts ?? limit;
    const used = Object.hasOwn(attempts, stage.id) ? attempts[stage.id] : 0;
    if (
      max > limit ||
      used === undefined ||
      !Number.isSafeInteger(used) ||
      used < 0 ||
      used >= max
    ) {
      return { reason: "RetryLimit", stage: stage.id };
    }

    const problem = checkBinding(run, policy, binding(stage), stage.id);
    if (problem) return problem;
  }

  return null;
}

function validate(run: Snapshot, policy: Policy, attempts: Attempts) {
  const { orchestrator, stages } = run.profile;
  return (
    validateOrder(stages) ??
    checkBinding(run, policy, `orchestrator:${orchestrator.use}`, "orchestrator") ??
    validateStages(run, policy, attempts) ??
    validateRequirements(run, policy) ??
    validateApprovals(run) ??
    validateChecks(run, policy) ??
    validateSetup(run, policy)
  );
}

function diff(before: Snapshot, after: Snapshot) {
  const keys = new Set([...Object.keys(before.values), ...Object.keys(after.values)]);
  const changed = [...keys].filter(
    (key) => JSON.stringify(before.values[key]) !== JSON.stringify(after.values[key]),
  );

  for (const field of ["name", "profile", "selection", "paths", "origins", "rejected"] as const) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) changed.push(field);
  }

  return changed.sort();
}

/** Inspect a frozen snapshot against fresh grants. No extension loading or execution authority. */
export function inspectRun(
  snapshot: Snapshot,
  policy: Policy,
  attempts: Attempts,
  previous?: Snapshot,
) {
  const validation = validate(snapshot, policy, attempts);
  const changed = previous ? diff(previous, snapshot) : [];

  return { snapshot, validation, changed };
}
