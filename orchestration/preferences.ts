import type { Configuration } from "../core/configuration.ts";
import { Result } from "effect";
import { groups } from "../core/settings.ts";
import { layerFields } from "./layer-origin.ts";

/** Supply text, a number, a boolean, or a read-only string list. */
type Value =
  /** Use text for a setting such as the model variant. */
  | string
  /** Use a number for settings such as the attempt limit. */
  | number
  /** Use a boolean to enable or disable features such as human review. */
  | boolean
  /** Provide a read-only list of strings as one setting's value. */
  | readonly string[];

/** Choose whether to replace a list or merge items into it. */
type Edit =
  /** Use the supplied list instead of the previous list. */
  | {
      /** Supply all replacement items as a read-only string list. */
      readonly replace: readonly string[];
    }
  /** Merge items with the existing list, respecting restrictions on new permissions. */
  | {
      /** Supply a read-only list of strings for the merge. */
      readonly extend: readonly string[];
    };

/** Provide a direct value, a list edit, or a mapping of named entries. */
type Field =
  /** Supply text, a number, a boolean, or a string list directly. */
  | Value
  /** Request an explicit list replacement or extension. */
  | Edit
  /** Supply a read-only mapping from entry names to strings or numbers. */
  | Readonly<
      Record<
        string,
        /** Assign a text value to one named entry. */
        | string
        /** Assign a numeric value to one named entry. */
        | number
      >
    >;

/** Receive the setting key, source, and reason for each rejected change. */
type Rejection = {
  /** The key identifies which setting the source tried to change. */
  key: string;
  /** The source identifies the layer that proposed the rejected change. */
  source: string;
  /** The reason distinguishes permission violations, limit increases, and attempts to disable human review. */
  reason: string;
};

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

/** Initialize empty collections for values, setting sources, item sources, and rejections. */
function newState() {
  return {
    items: new Map<string, Map<string, Set<string>>>(),
    values: new Map<string, Value>(),
    origins: new Map<string, string[]>(),
    rejected: Array<Rejection>(),
  };
}

/** Track merged values, sources by setting and item, and rejected changes. */
type State = ReturnType<typeof newState>;

/** Return whether the value is an array without checking its contents. */
function list(
  value:
    /** Supply any preference entry to determine whether it is itself a list. */
    | Field
    /** A missing preference never counts as a list. */
    | undefined,
): value is readonly string[] {
  return Array.isArray(value);
}

/** Record the contributing sources in first-seen order and drop superseded origins. */
function write(
  state: State,
  key: string,
  value: Value,
  source: string,
  previous: readonly string[] = [],
) {
  state.values.set(key, value);

  state.origins.set(key, [...new Set([...previous, source])]);
}

/** Both layers still contribute to a merged list, even if an intersection is empty. */
function writeMergedList(state: State, key: string, items: readonly string[], source: string) {
  write(state, key, items, source, state.origins.get(key));
}

/** Identify a setting that tries to grant a new permission. */
function permissionChange(key: string, source: string): Rejection {
  return {
    key,
    source,
    reason: "Permission",
  };
}

/**
 * Report a rejected increase without changing the current ceiling.
 * @param key Fully qualified setting whose current value would be exceeded.
 * @param source Layer or profile that proposed the higher value.
 * @returns The rejection shared by scalar settings and orchestrator limits.
 */
export function limitIncrease(key: string, source: string): Rejection {
  return {
    key,
    source,
    reason: "Limit",
  };
}

/** Identify an attempt to disable required human review. */
function disabledReview(key: string, source: string): Rejection {
  return {
    key,
    source,
    reason: "Mandatory",
  };
}

/** Intersect existing restricted lists, flag new permissions, and merge other lists without duplicates. */
function mergeList(state: State, key: string, items: readonly string[], source: string) {
  const previous = state.values.get(key);
  if (!list(previous)) {
    return write(state, key, items, source);
  }

  if (restricted.has(key)) {
    const permitted = previous;

    /** Identify an incoming permission absent from the previous list. */
    function isNewPermission(item: string) {
      return !permitted.includes(item);
    }

    /** Check whether the requested permissions extend the current grant. */
    function introducesPermission() {
      return items.some(isNewPermission);
    }

    if (introducesPermission()) {
      state.rejected.push(permissionChange(key, source));
    }

    /** Keep an existing permission if the incoming list includes it. */
    function remainsPermitted(item: string) {
      return items.includes(item);
    }

    /** Retain only previously granted permissions in their original order. */
    function intersectPermissions() {
      return permitted.filter(remainsPermitted);
    }

    return writeMergedList(state, key, intersectPermissions(), source);
  }

  return writeMergedList(state, key, [...new Set([...previous, ...items])], source);
}

/** Reject increases to numeric limits and attempts to disable mandatory human review. */
function scalar(state: State, key: string, value: Value, source: string) {
  const previous = state.values.get(key);

  /** A proposed number exceeds an existing numeric limit, including a tool limit. */
  function raisesNumericLimit() {
    return (
      typeof previous === "number" &&
      typeof value === "number" &&
      (limits.has(key) || key.startsWith("tools.limits.")) &&
      value > previous
    );
  }

  if (raisesNumericLimit()) {
    state.rejected.push(limitIncrease(key, source));

    return;
  }

  /** The proposed change switches human review from enabled to disabled. */
  function disablesHumanReview() {
    return key === "evaluation.humanReview" && previous === true && value === false;
  }

  if (disablesHumanReview()) {
    state.rejected.push(disabledReview(key, source));

    return;
  }

  write(state, key, value, source);
}

/** Merge values, edits, or named entries and trace mandatory list items to their sources. */
function merge(state: State, key: string, value: Field, source: string) {
  if (typeof value !== "object") {
    return scalar(state, key, value, source);
  }

  if (list(value)) {
    if (mandatory.has(key)) {
      recordItems(state, key, value, source);
    }

    /** The key identifies a mandatory or restricted list. */
    function isMandatoryOrRestrictedList() {
      return mandatory.has(key) || restricted.has(key);
    }

    if (isMandatoryOrRestrictedList()) {
      return mergeList(state, key, value, source);
    }

    return write(state, key, value, source);
  }

  /** Require an array before applying a replacement edit. */
  function hasReplacementList(
    candidate: Exclude<Extract<Field, object>, readonly string[]>,
  ): candidate is Extract<typeof value, Record<"replace", readonly string[]>> {
    return "replace" in candidate && list(candidate.replace);
  }

  if (hasReplacementList(value)) {
    return write(state, key, value.replace, source);
  }

  /** Require an array before applying an extension edit. */
  function hasExtensionList(
    candidate: Exclude<Extract<Field, object>, readonly string[]>,
  ): candidate is Extract<typeof value, Record<"extend", readonly string[]>> {
    return "extend" in candidate && list(candidate.extend);
  }

  if (hasExtensionList(value)) {
    return mergeList(state, key, value.extend, source);
  }

  for (const [id, entry] of Object.entries(value)) {
    scalar(state, `${key}.${id}`, entry, source);
  }
}

/** Record each harness's implementation, profile, options, and skill bindings with their source. */
function harnesses(state: State, settings: typeof Configuration.Type, source: string) {
  for (const [name, harness] of Object.entries(settings.harnesses ?? {})) {
    const key = `harnesses.${name}`;

    if (harness.use) {
      write(state, `${key}.use`, harness.use, source);
    }

    if (harness.profile) {
      write(state, `${key}.profile`, harness.profile, source);
    }

    for (const [id, value] of Object.entries(harness.options ?? {})) {
      write(state, `${key}.options.${id}`, value, source);
    }

    for (const [id, value] of Object.entries(harness.bindings?.skills ?? {})) {
      write(state, `${key}.bindings.skills.${id}`, value, source);
    }
  }
}

/** Recognize only group names that the settings registry defines directly. */
function isGroup(name: string): name is keyof typeof groups {
  return Object.hasOwn(groups, name);
}

/** Merge one source's harness settings, denials, and recognized preference groups. */
function apply(state: State, settings: typeof Configuration.Type, source: string) {
  harnesses(state, settings, source);

  if (settings.denials) {
    merge(state, "denials", settings.denials, source);
  }

  for (const group of Object.keys(groups)) {
    if (!isGroup(group)) {
      continue;
    }

    const fields = settings[group];
    if (!fields) {
      continue;
    }

    for (const [field, value] of Object.entries<Field>(fields)) {
      merge(state, `${group}.${field}`, value, source);
    }
  }
}

/** Track each mandatory item's distinct sources separately for each setting. */
function recordItems(state: State, key: string, items: readonly string[], source: string) {
  const byItem = state.items.get(key) ?? new Map<string, Set<string>>();

  for (const item of items) {
    const sources = byItem.get(item) ?? new Set<string>();

    sources.add(source);

    byItem.set(item, sources);
  }

  state.items.set(key, byItem);
}

/** Return the first blocked requirement with distinct contributing sources, or nothing. */
function conflicts(state: State, required: string, blocked: string) {
  const needs = state.items.get(required);

  const denied = state.items.get(blocked);

  if (!needs) {
    return undefined;
  }

  if (!denied) {
    return undefined;
  }

  for (const [item, origins] of needs) {
    const blockers = denied.get(item);
    if (!blockers) {
      continue;
    }

    return {
      reason: "Denied",
      key: required,
      item,
      sources: [...new Set([...origins, ...blockers])],
    };
  }

  return undefined;
}

/** Mask sensitive settings and their descendants in place, then return values, sources, and rejections. */
function redact(state: State) {
  for (const key of state.values.keys()) {
    /** Match the sensitive key itself or any setting nested beneath it. */
    function matchesSensitiveSetting(field: string) {
      return key === field || key.startsWith(`${field}.`);
    }

    /** Check whether the change affects a restricted setting. */
    function touchesSensitiveSetting() {
      return sensitive.some(matchesSensitiveSetting);
    }

    if (touchesSensitiveSetting()) {
      state.values.set(key, "[redacted]");
    }
  }

  return {
    values: layerFields(state.values),
    origins: layerFields(state.origins),
    rejected: state.rejected,
  };
}

/** Combine decoded preferences without letting higher layers widen mandatory bounds. */
export function mergeSettings(
  inputs: readonly {
    /** Supply one layer's decoded configuration for merging. */
    settings: typeof Configuration.Type;
    /** Name the source for tracking contributions and rejected changes. */
    source: string;
  }[],
) {
  const state = newState();

  write(state, "output.responseLength", "short", "platform");

  for (const { settings, source } of inputs) {
    apply(state, settings, source);
  }

  const conflict =
    conflicts(state, "skills.required", "skills.disabled") ??
    conflicts(state, "tools.required", "denials");
  if (conflict) {
    return Result.fail(conflict);
  }

  return Result.succeed(redact(state));
}
