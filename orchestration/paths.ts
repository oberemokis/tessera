import { posix } from "node:path";
import { Result } from "effect";
import type { Layer } from "./settings.ts";

type Binding = { layer: Layer; value: string };
type Aliases = Map<string, Binding>;

function root(layer: Layer) {
  if (layer.root) return layer.root;

  return layer.kind === "personal" || layer.kind === "user" ? "user" : "project";
}

function relative(base: string, value: string) {
  if (!value || value.startsWith("/") || /[:\\$\0]/u.test(value)) return undefined;

  const path = posix.join(base, value);

  return path === ".." || path.startsWith("../") ? undefined : path;
}

function resolve(binding: Binding, aliases: Aliases) {
  const seen = new Set<string>();
  const suffix: string[] = [];
  let { layer, value } = binding;

  while (value.startsWith("@")) {
    const [name, ...parts] = value.split("/");
    if (!name || seen.has(name)) return undefined;

    const next = aliases.get(name);
    if (!next) return undefined;

    seen.add(name);
    if (parts.length) suffix.unshift(parts.join("/"));

    ({ layer, value } = next);
  }

  const path = relative(posix.dirname(layer.file), [value, ...suffix].join("/"));

  return path && `${root(layer)}:${path}`;
}

function invalid(layer: Layer) {
  return Result.fail({ reason: "InvalidPath", sources: [`${layer.kind}:${layer.file}`] });
}

/** Resolve logical roots only. Physical containment and grants belong to preflight. */
export function bindPaths(layers: readonly Layer[]) {
  const aliases: Aliases = new Map();
  const bindings = new Map<string, { layer: Layer; items: readonly string[] }>();

  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer.config.aliases ?? {})) {
      if (!/^@[\w.-]+$/u.test(name)) return invalid(layer);

      aliases.set(name, { layer, value });
    }

    for (const [key, value] of Object.entries(layer.config.paths ?? {})) {
      bindings.set(key, { layer, items: typeof value === "string" ? [value] : value });
    }

    for (const [name, source] of Object.entries(layer.config.sources ?? {})) {
      bindings.set(`sources.${name}`, { layer, items: [source.path] });
    }
  }

  for (const binding of aliases.values()) {
    if (!resolve(binding, aliases)) return invalid(binding.layer);
  }

  const paths = new Map<string, string[]>();
  const origins = new Map<string, string[]>();

  for (const [name, { layer }] of aliases) {
    origins.set(`aliases.${name}`, [`${layer.kind}:${layer.file}`]);
  }

  for (const [key, { layer, items }] of bindings) {
    const values: string[] = [];

    for (const value of items) {
      const path = resolve({ layer, value }, aliases);
      if (!path || (key === "local" && !path.startsWith("project:"))) return invalid(layer);

      values.push(path);
    }

    paths.set(key, values);
    origins.set(`paths.${key}`, [`${layer.kind}:${layer.file}`]);
  }

  return Result.succeed({ paths: Object.fromEntries(paths), origins: Object.fromEntries(origins) });
}
