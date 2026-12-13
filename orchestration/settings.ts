import { Result } from "effect";
import type { Configuration } from "../core/configuration.ts";
import type { Profile } from "../core/settings.ts";
import { bindPaths } from "./paths.ts";
import { mergeSettings } from "./preferences.ts";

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
  kind: Exclude<(typeof order)[number], "workspace">;
  file: string;
  root?: "project" | "module" | "workspace" | "user";
  config: typeof Configuration.Type;
};

type Selection = { taskType?: string; choice?: string | undefined };
type Choice = { name: string; selection: string };

function origin(layer: Layer) {
  return `${layer.kind}:${layer.file}`;
}

function agentScopeViolation({ kind, config }: Layer) {
  if (kind !== "agent") return false;

  const allowed = ["version", "agents", "models", "context", "output"];

  return Object.keys(config).some((key) => !allowed.includes(key));
}

function select(layers: readonly Layer[], request: Selection) {
  const profiles = new Map<string, { profile: typeof Profile.Type; source: string }>();
  let fallback: Choice | undefined;
  let mapped: Choice | undefined;

  for (const layer of layers) {
    const { config } = layer;
    const source = origin(layer);

    if (agentScopeViolation(layer)) {
      return Result.fail({ reason: "AgentScope", sources: [source] });
    }

    for (const [name, profile] of Object.entries(config.profiles ?? {})) {
      profiles.set(name, { profile, source });
    }

    if (config.defaultProfile) fallback = { name: config.defaultProfile, selection: source };

    const map = config.byTaskType;
    if (map && request.taskType && Object.hasOwn(map, request.taskType)) {
      const name = map[request.taskType];
      if (name) mapped = { name, selection: source };
    }
  }

  return choose(profiles, request, mapped ?? fallback);
}

function choose(
  profiles: ReadonlyMap<string, { profile: typeof Profile.Type; source: string }>,
  request: Selection,
  defaultChoice: Choice | undefined,
) {
  const choice =
    request.choice !== undefined ? { name: request.choice, selection: "explicit" } : defaultChoice;
  if (!choice) return Result.fail({ reason: "ProfileRequired", sources: [] });

  const selected = profiles.get(choice.name);
  if (!selected) return Result.fail({ reason: "UnknownProfile", sources: [choice.selection] });

  const ids = selected.profile.stages.map((stage) => stage.id);
  if (new Set(ids).size !== ids.length)
    return Result.fail({ reason: "DuplicateStage", sources: [selected.source] });

  return Result.succeed({ ...choice, ...selected });
}

function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);

    Object.freeze(value);
  }

  return value;
}

function definitions(layers: readonly Layer[], name: string) {
  const entries = [];

  for (const layer of layers) {
    const profiles = layer.config.profiles;
    if (!profiles || !Object.hasOwn(profiles, name)) continue;

    const profile = profiles[name];
    if (profile) entries.push({ profile, source: `profile:${origin(layer)}` });
  }

  return entries;
}

type Definitions = ReturnType<typeof definitions>;

function ceiling(entries: Definitions, key: "maxAttempts" | "concurrency") {
  const field = `orchestrator.${key}`;
  const rejected = [];
  let limit: number | undefined;
  let sources: string[] = [];

  for (const { profile, source } of entries) {
    const value = profile.orchestrator[key];
    if (value === undefined) continue;

    if (limit !== undefined && value > limit) {
      rejected.push({ key: field, source, reason: "Limit" });
      continue;
    }

    if (value !== limit) sources = [];

    limit = value;
    sources.push(source);
  }

  return { field, limit, sources, rejected };
}

function constrainCoordinator(selected: typeof Profile.Type, source: string, entries: Definitions) {
  const orchestrator = { ...selected.orchestrator };
  const origins: Record<string, string[]> = {};
  const rejected = [];

  for (const key of Object.keys(orchestrator)) {
    origins[`orchestrator.${key}`] = [`profile:${source}`];
  }

  for (const key of ["maxAttempts", "concurrency"] as const) {
    const cap = ceiling(entries, key);
    if (cap.limit === undefined) continue;

    orchestrator[key] = cap.limit;
    origins[cap.field] = cap.sources;
    rejected.push(...cap.rejected);
  }

  const required = entries.filter((entry) => entry.profile.orchestrator.approvals?.length);
  if (required.length) {
    const ids = required.flatMap((entry) => entry.profile.orchestrator.approvals ?? []);

    orchestrator.approvals = [...new Set(ids)];
    origins["orchestrator.approvals"] = required.map((entry) => entry.source);
  }

  return { orchestrator, origins, rejected };
}

function preferences(layers: readonly Layer[], entries: Definitions) {
  const inputs = layers.map((layer) => ({
    settings: layer.config,
    source: origin(layer),
    rank: order.indexOf(layer.kind),
  }));

  // Route replacement is independent of the constraints attached to its name.
  for (const { profile, source } of entries) {
    if (profile.settings)
      inputs.push({
        settings: { version: 1, ...profile.settings },
        source,
        rank: order.indexOf("workspace"),
      });
  }

  return mergeSettings(inputs.sort((a, b) => a.rank - b.rank));
}

/** Resolve one immutable launch preview. No runtime observations participate in selection. */
export function resolveRun(input: readonly Layer[], request: Selection) {
  const layers = input.toSorted((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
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
      profile: { orchestrator: coordinator.orchestrator, stages },
      ...merged,
      rejected: [...merged.rejected, ...coordinator.rejected],
      origins,
      paths,
    };

    return freeze(structuredClone(snapshot));
  });
}
