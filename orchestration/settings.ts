import { formatLayerOrigin } from "./layer-origin.ts";
import { Predicate, Result } from "effect";
import type { Configuration } from "../core/configuration.ts";
import type { Profile } from "../core/settings.ts";
import { bindPaths } from "./paths.ts";
import { limitIncrease, mergeSettings } from "./preferences.ts";

const order = [
  "platform",
  "harnessDefaults",
  "system",
  "organization",
  "user",
  "project",
  "module",
  "harness",
  "workspace",
  "agent",
  "personal",
  "private",
  "parent",
  "run",
] as const;

/** A decoded source with a trusted scope and root-relative declaring filename. */
export type Layer = {
  /** Supply the layer's precedence scope, excluding workspace. */
  kind: Exclude<(typeof order)[number], "workspace">;

  /** Supply the declaring filename relative to the layer's root. */
  file: string;

  /** Optionally override the layer's default root for logical paths. */
  root?:
    /** Interpret the declaring filename relative to the project root. */
    | "project"
    /** Interpret the declaring filename relative to the module root. */
    | "module"
    /** Interpret the declaring filename relative to the workspace root. */
    | "workspace"
    /** Interpret the declaring filename relative to the user root. */
    | "user";

  /** Supply the decoded configuration for this layer. */
  config: typeof Configuration.Type;
};

/** Optionally supply a task type and an overriding profile name. */
type Selection = {
  /** Optionally specify the task type for profile lookup. */
  taskType?: string;
  /** Optionally name a profile to override task mappings and defaults. */
  choice?:
    /** Request the named profile explicitly, bypassing task mappings and defaults. */
    | string
    /** Defer to the task mapping or default profile, if available. */
    | undefined;
};

/** Pair the chosen profile name with the source of that choice. */
type Choice = {
  /** Name the profile to retrieve from the collected definitions. */
  name: string;
  /** Identify the selecting layer or mark the choice as explicit. */
  selection: string;
};

/** A single profile definition and the layer to blame for an invalid stage list. */
type Definition = {
  /** Complete replacement route selected by profile name. */
  profile: typeof Profile.Type;
  /** Scope-qualified filename of this declaration. */
  source: string;
};

/** Complete sequence of stage declarations in a single profile. */
type Stages = (typeof Profile.Type)["stages"];

/** Match stage identities across harness, tool, decision and agent variants. */
function stageId(stage: Stages[number]) {
  return stage.id;
}

/** Reject repeated IDs even if the corresponding stages run different operations. */
function hasDuplicateStageIds(stages: Stages) {
  return new Set(stages.map(stageId)).size !== stages.length;
}

/**
 * Keep the reason for selecting a profile independent of its final definition.
 * @param name Profile requested explicitly or by a matching layer.
 * @param selection Origin of the choice, or "explicit" for a request override.
 * @returns The selected name and the source to report if it cannot be resolved.
 */
function profileChoice(name: string, selection: string): Choice {
  return {
    name,
    selection,
  };
}

/** Ignore prototype names and empty mappings when looking up a task default. */
function mappedChoice(
  layer: Layer,
  task:
    /** Supply the task type to look up in this layer's profile mappings. */
    | string
    /** Without a task type, this layer contributes no mapped profile. */
    | undefined,
  source: string,
) {
  const map = layer.config.byTaskType;
  if (!map) {
    return undefined;
  }

  if (!task) {
    return undefined;
  }

  if (!Object.hasOwn(map, task)) {
    return undefined;
  }

  const name = map[task];
  if (!name) {
    return undefined;
  }

  return profileChoice(name, source);
}

/** A type-specific mapping overrides a default, but never an explicit selection. */
function requestedProfile(
  request: Selection,
  defaultChoice:
    /** Use this profile choice and its source when the request omits a profile. */
    | Choice
    /** Leave the profile unselected unless the request explicitly names one. */
    | undefined,
) {
  if (request.choice === undefined) {
    return defaultChoice;
  }

  return profileChoice(request.choice, "explicit");
}

/** Flag agent layers with top-level settings beyond version, agents, models, context, and output. */
function agentScopeViolation({ kind, config }: Layer) {
  if (kind !== "agent") {
    return false;
  }

  const allowed = ["version", "agents", "models", "context", "output"];

  /** Reject any top-level setting outside the agent override surface. */
  function forbidden(key: string) {
    return !allowed.includes(key);
  }

  return Object.keys(config).some(forbidden);
}

/** Identify the layer that attempted an out-of-scope agent setting. */
function invalidAgentScope(source: string) {
  return {
    reason: "AgentScope",
    sources: [source],
  };
}

/** Replace the selected route for each profile declared by this layer. */
function registerProfiles(
  profiles: Map<string, Definition>,
  config: Layer["config"],
  source: string,
) {
  for (const [name, profile] of Object.entries(config.profiles ?? {})) {
    profiles.set(name, {
      profile,
      source,
    });
  }
}

/** Reject forbidden agent settings and prioritize explicit choices, task mappings, then defaults. */
function select(layers: readonly Layer[], request: Selection) {
  const profiles = new Map<string, Definition>();

  let fallback:
    /** Track the latest nonempty default profile name and its source. */
    | Choice
    /** No layer has supplied a nonempty default profile name so far. */
    | undefined;

  let mapped:
    /** Track the latest matching task mapping and its source. */
    | Choice
    /** No layer has supplied a matching task mapping so far. */
    | undefined;

  for (const layer of layers) {
    const { config } = layer;

    const source = formatLayerOrigin(layer);

    if (agentScopeViolation(layer)) {
      return Result.fail(invalidAgentScope(source));
    }

    registerProfiles(profiles, config, source);

    if (config.defaultProfile) {
      fallback = profileChoice(config.defaultProfile, source);
    }

    mapped = mappedChoice(layer, request.taskType, source) ?? mapped;
  }

  return choose(profiles, request, mapped ?? fallback);
}

/** Report a missing choice without inventing a source. */
function profileRequired() {
  return {
    reason: "ProfileRequired",
    sources: [],
  };
}

/** Attribute an unknown profile to the layer that selected it. */
function unknownProfile(source: string) {
  return {
    reason: "UnknownProfile",
    sources: [source],
  };
}

/** Identify the definition containing repeated stage IDs. */
function duplicateStage(source: string) {
  return {
    reason: "DuplicateStage",
    sources: [source],
  };
}

/** Return the chosen definition or reject missing selections, unknown profiles, or duplicate stage IDs. */
function choose(
  profiles: ReadonlyMap<string, Definition>,
  request: Selection,
  defaultChoice:
    /** Supply a default profile choice for requests without an explicit selection. */
    | Choice
    /** Require an explicit profile choice when no default is available. */
    | undefined,
) {
  const choice = requestedProfile(request, defaultChoice);

  if (!choice) {
    return Result.fail(profileRequired());
  }

  const selected = profiles.get(choice.name);
  if (!selected) {
    return Result.fail(unknownProfile(choice.selection));
  }

  if (hasDuplicateStageIds(selected.profile.stages)) {
    return Result.fail(duplicateStage(selected.source));
  }

  return Result.succeed({
    ...choice,
    ...selected,
  });
}

/** Recursively freeze objects in place and return the original value. */
function freeze<T>(value: T): Readonly<T> {
  if (Predicate.isObjectOrArray(value)) {
    for (const child of Object.values(value)) {
      freeze(child);
    }

    Object.freeze(value);
  }

  return value;
}

/**
 * Qualify settings contributed by a profile, distinct from its enclosing layer.
 * @param source Scope and file of the layer declaring the profile.
 * @returns The profile origin used for both accepted and rejected settings.
 */
function formatProfileOrigin(source: string) {
  return `profile:${source}`;
}

/**
 * Name an orchestrator setting consistently in the origin and rejection lists.
 * @param key Field name within the orchestrator configuration.
 * @returns The key qualified by the orchestrator namespace.
 */
function orchestratorField(key: string) {
  return `orchestrator.${key}`;
}

/** Collect each layer's own definition of the named profile with its source. */
function definitions(layers: readonly Layer[], name: string) {
  const entries = [];

  for (const layer of layers) {
    const profiles = layer.config.profiles;

    if (!profiles) {
      continue;
    }

    // Inherited names such as "constructor" do not declare a profile in this layer.
    if (!Object.hasOwn(profiles, name)) {
      continue;
    }

    const profile = profiles[name];

    if (profile) {
      entries.push({
        profile,
        source: formatProfileOrigin(formatLayerOrigin(layer)),
      });
    }
  }

  return entries;
}

/** Receive matching profile definitions and their sources in layer order. */
type Definitions = ReturnType<typeof definitions>;

/** Identify the numeric ceiling to enforce across all definitions of a profile. */
type CoordinatorLimit =
  /** Bound the number of attempts. */
  | "maxAttempts"
  /** Bound the number of simultaneous operations. */
  | "concurrency";

/** A proposed limit may tighten an earlier declaration but cannot relax it. */
function raisesCeiling(
  proposed: number,
  current:
    /** The strictest limit seen so far. */
    | number
    /** The first declaration sets the limit. */
    | undefined,
) {
  return current !== undefined && proposed > current;
}

/** Keep the lowest declared limit, track its sources, and report attempted increases. */
function ceiling(entries: Definitions, key: CoordinatorLimit) {
  const field = orchestratorField(key);

  const rejected = [];

  let limit:
    /** Track the lowest limit declared so far. */
    | number
    /** No profile definition has supplied a limit for this setting yet. */
    | undefined;

  let sources: string[] = [];

  for (const { profile, source } of entries) {
    const value = profile.orchestrator[key];
    if (value === undefined) {
      continue;
    }

    if (raisesCeiling(value, limit)) {
      rejected.push(limitIncrease(field, source));

      continue;
    }

    // A tie keeps every origin; only a stricter ceiling supersedes earlier sources.
    if (value !== limit) {
      sources = [];
    }

    limit = value;

    sources.push(source);
  }

  return {
    field,
    limit,
    sources,
    rejected,
  };
}

/** Only layers with explicit approval requirements contribute to the union. */
function requiresApproval(entry: Definition) {
  return entry.profile.orchestrator.approvals?.length;
}

/** Preserve declaration order within each contributing profile. */
function approvalIds(entry: Definition) {
  return entry.profile.orchestrator.approvals ?? [];
}

/** Retain the source even when another layer requires the same approval. */
function approvalSource(entry: Definition) {
  return entry.source;
}

/** Apply a requirement if any applicable profile declared it. */
function approvalRequirements(entries: Definitions) {
  /** Include only layers that explicitly require approvals. */
  function approvalDeclarations() {
    return entries.filter(requiresApproval);
  }

  const required = approvalDeclarations();
  if (!required.length) {
    return undefined;
  }

  /** Preserve the origin of each contributing approval requirement. */
  function approvalSources() {
    return required.map(approvalSource);
  }

  return {
    ids: [...new Set(required.flatMap(approvalIds))],
    sources: approvalSources(),
  };
}

/** Apply the strictest limits and all required approvals, recording sources and rejected increases. */
function constrainCoordinator(selected: typeof Profile.Type, source: string, entries: Definitions) {
  const orchestrator = {
    ...selected.orchestrator,
  };

  const origins: Record<string, string[]> = {};

  for (const key of Object.keys(orchestrator)) {
    origins[orchestratorField(key)] = [formatProfileOrigin(source)];
  }

  /** Apply numeric ceilings in reporting order and retain the origin of each rejected increase. */
  function applyLimits() {
    const rejected = [];

    for (const key of ["maxAttempts", "concurrency"] as const) {
      const cap = ceiling(entries, key);
      if (cap.limit === undefined) {
        continue;
      }

      orchestrator[key] = cap.limit;

      origins[cap.field] = cap.sources;

      rejected.push(...cap.rejected);
    }

    return rejected;
  }

  /** Replace the selected profile's approvals with the union of all mandatory approvals. */
  function applyApprovals() {
    const approvals = approvalRequirements(entries);

    if (approvals) {
      orchestrator.approvals = approvals.ids;

      origins[orchestratorField("approvals")] = approvals.sources;
    }
  }

  const rejected = applyLimits();

  applyApprovals();

  return {
    orchestrator,
    origins,
    rejected,
  };
}

/** Rank ordinary settings alongside workspace profile preferences. */
function preference(layer: Layer) {
  return {
    settings: layer.config,
    source: formatLayerOrigin(layer),
    rank: order.indexOf(layer.kind),
  };
}

/** Keep all original layers so rejection reports can name their source. */
function layerPreferences(layers: readonly Layer[]) {
  return layers.map(preference);
}

/** Preserve input order for preferences at the same rank. */
function byRank(left: ReturnType<typeof preference>, right: ReturnType<typeof preference>) {
  return left.rank - right.rank;
}

/** Apply less specific scopes before their overrides. */
function byScope(left: Layer, right: Layer) {
  return order.indexOf(left.kind) - order.indexOf(right.kind);
}

/** Leave the caller's declarations in place when resolving precedence. */
function orderedLayers(input: readonly Layer[]) {
  return input.toSorted(byScope);
}

/** Merge settings by precedence, ranking profile settings at workspace scope. */
function preferences(layers: readonly Layer[], entries: Definitions) {
  const inputs = layerPreferences(layers);

  // Route replacement is independent of the constraints attached to its name.
  for (const { profile, source } of entries) {
    if (profile.settings) {
      inputs.push({
        settings: {
          version: 1,
          ...profile.settings,
        },
        source,
        rank: order.indexOf("workspace"),
      });
    }
  }

  return mergeSettings(inputs.sort(byRank));
}

/** Resolve one immutable launch preview. No runtime observations participate in selection. */
export function resolveRun(input: readonly Layer[], request: Selection) {
  const layers = orderedLayers(input);

  /** Return a frozen launch snapshot or propagate selection, settings, or path failures. */
  return Result.gen(function* () {
    const { profile, source, name, selection } = yield* select(layers, request);

    const entries = definitions(layers, name);

    const merged = yield* preferences(layers, entries);

    const { paths, origins: pathOrigins } = yield* bindPaths(layers);

    const coordinator = constrainCoordinator(profile, source, entries);

    const { stages } = profile;

    const origins: Record<string, readonly string[]> = {
      ...merged.origins,
      ...pathOrigins,
      ...coordinator.origins,
      profile: [source],
    };

    const snapshot = {
      name,
      selection,
      profile: {
        orchestrator: coordinator.orchestrator,
        stages,
      },
      ...merged,
      rejected: [...merged.rejected, ...coordinator.rejected],
      origins,
      paths,
    };

    return freeze(structuredClone(snapshot));
  });
}
