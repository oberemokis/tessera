import type { Configuration } from "../core/configuration.ts";
import { Result } from "effect";
import { groups } from "../core/settings.ts";

type Value = string | number | boolean | readonly string[];
type Edit = { readonly replace: readonly string[] } | { readonly extend: readonly string[] };
type Field = Value | Edit | Readonly<Record<string, string | number>>;
type Rejection = { key: string; source: string; reason: string };

const mandatory = new Set([
  "objectives.constraints",
  "objectives.acceptanceCriteria",
  "objectives.requiredArtifacts",
  "models.requiredCapabilities",
  "runtime.requiredCapabilities",
  "skills.required",
  "skills.disabled",
  "tools.required",
  "policies.approvals",
  "evaluation.checks",
  "evaluation.evidence",
  "denials",
]);
const restricted = new Set(["policies.permissions", "policies.dataAccess"]);
const limits = new Set([
  "resources.cost",
  "resources.duration",
  "resources.tokens",
  "resources.calls",
  "resources.concurrency",
  "composition.maxDepth",
  "composition.maxChildren",
  "workflow.parallelism",
  "recovery.attempts",
  "recovery.timeout",
  "evaluation.maxCorrections",
]);
const sensitive = ["instructions.variables", "runtime.connection", "skills.options"];

function newState() {
  return {
    items: new Map<string, Map<string, Set<string>>>(),
    values: new Map<string, Value>(),
    origins: new Map<string, string[]>(),
    rejected: Array<Rejection>(),
  };
}

type State = ReturnType<typeof newState>;

function list(value: Field | undefined): value is readonly string[] {
  return Array.isArray(value);
}

function write(state: State, key: string, value: Value, source: string, combine = false) {
  const previous = combine ? (state.origins.get(key) ?? []) : [];

  state.values.set(key, value);
  state.origins.set(key, [...new Set([...previous, source])]);
}

function mergeList(state: State, key: string, items: readonly string[], source: string) {
  const previous = state.values.get(key);
  if (!list(previous)) return write(state, key, items, source);

  if (restricted.has(key)) {
    if (items.some((item) => !previous.includes(item)))
      state.rejected.push({ key, source, reason: "Permission" });

    return write(
      state,
      key,
      previous.filter((item) => items.includes(item)),
      source,
      true,
    );
  }

  return write(state, key, [...new Set([...previous, ...items])], source, true);
}

function scalar(state: State, key: string, value: Value, source: string) {
  const previous = state.values.get(key);

  if (
    typeof previous === "number" &&
    typeof value === "number" &&
    (limits.has(key) || key.startsWith("tools.limits.")) &&
    value > previous
  ) {
    state.rejected.push({ key, source, reason: "Limit" });
    return;
  }

  if (key === "evaluation.humanReview" && previous === true && value === false) {
    state.rejected.push({ key, source, reason: "Mandatory" });
    return;
  }

  write(state, key, value, source);
}

function merge(state: State, key: string, value: Field, source: string) {
  if (typeof value !== "object") return scalar(state, key, value, source);
  if (list(value)) {
    if (mandatory.has(key)) recordItems(state, key, value, source);

    if (mandatory.has(key) || restricted.has(key)) return mergeList(state, key, value, source);

    return write(state, key, value, source);
  }

  if ("replace" in value && list(value.replace)) return write(state, key, value.replace, source);
  if ("extend" in value && list(value.extend)) return mergeList(state, key, value.extend, source);

  for (const [id, entry] of Object.entries(value)) {
    scalar(state, `${key}.${id}`, entry, source);
  }
}

function harnesses(state: State, settings: typeof Configuration.Type, source: string) {
  for (const [name, harness] of Object.entries(settings.harnesses ?? {})) {
    const key = `harnesses.${name}`;
    if (harness.use) write(state, `${key}.use`, harness.use, source);
    if (harness.profile) write(state, `${key}.profile`, harness.profile, source);

    for (const [id, value] of Object.entries(harness.options ?? {})) {
      write(state, `${key}.options.${id}`, value, source);
    }

    for (const [id, value] of Object.entries(harness.bindings?.skills ?? {})) {
      write(state, `${key}.bindings.skills.${id}`, value, source);
    }
  }
}

function isGroup(name: string): name is keyof typeof groups {
  return Object.hasOwn(groups, name);
}

function apply(state: State, settings: typeof Configuration.Type, source: string) {
  harnesses(state, settings, source);

  if (settings.denials) merge(state, "denials", settings.denials, source);

  for (const group of Object.keys(groups)) {
    if (!isGroup(group)) continue;

    const fields = settings[group];
    if (!fields) continue;

    for (const [field, value] of Object.entries<Field>(fields)) {
      merge(state, `${group}.${field}`, value, source);
    }
  }
}

function recordItems(state: State, key: string, items: readonly string[], source: string) {
  const byItem = state.items.get(key) ?? new Map<string, Set<string>>();

  for (const item of items) {
    const sources = byItem.get(item) ?? new Set<string>();

    sources.add(source);
    byItem.set(item, sources);
  }

  state.items.set(key, byItem);
}

function conflicts(state: State, required: string, blocked: string) {
  const needs = state.items.get(required);
  const denied = state.items.get(blocked);
  if (!needs || !denied) return undefined;

  for (const [item, origins] of needs) {
    const blockers = denied.get(item);
    if (!blockers) continue;

    return {
      reason: "Denied",
      key: required,
      item,
      sources: [...new Set([...origins, ...blockers])],
    };
  }

  return undefined;
}
function redact(state: State) {
  for (const key of state.values.keys()) {
    if (sensitive.some((field) => key === field || key.startsWith(`${field}.`)))
      state.values.set(key, "[redacted]");
  }

  return {
    values: Object.fromEntries(state.values),
    origins: Object.fromEntries(state.origins),
    rejected: state.rejected,
  };
}

/** Combine decoded preferences without letting higher layers widen mandatory bounds. */
export function mergeSettings(
  inputs: readonly { settings: typeof Configuration.Type; source: string }[],
) {
  const state = newState();
  write(state, "output.responseLength", "short", "platform");

  for (const { settings, source } of inputs) apply(state, settings, source);

  const conflict =
    conflicts(state, "skills.required", "skills.disabled") ??
    conflicts(state, "tools.required", "denials");
  if (conflict) return Result.fail(conflict);

  return Result.succeed(redact(state));
}
