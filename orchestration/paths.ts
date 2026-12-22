import { formatLayerOrigin, layerFields } from "./layer-origin.ts";
import { posix } from "node:path";
import { Result } from "effect";
import type { Layer } from "./settings.ts";

/** Pair an unresolved path or alias reference with its declaring layer. */
type Binding = {
  /** Identify the layer that declared this path or alias. */
  layer: Layer;
  /** Supply the unresolved path or alias reference, including any suffix. */
  value: string;
};

/** Map alias names to their values and declaring layers. */
type Aliases = Map<string, Binding>;

/** Honor explicit roots; personal and user layers default to user, others to project. */
function root(layer: Layer) {
  if (layer.root) {
    return layer.root;
  }

  /** The layer belongs to either personal or user scope. */
  function isPersonalOrUserLayer() {
    return layer.kind === "personal" || layer.kind === "user";
  }

  return isPersonalOrUserLayer() ? "user" : "project";
}

/** A logical path must not use a drive, shell expansion or an absolute root. */
function invalidRelativePath(value: string) {
  return !value || value.startsWith("/") || /[:\\$\0]/u.test(value);
}

/** An alias may not climb above its own declaring scope. */
function escapesRoot(path: string) {
  return path === ".." || path.startsWith("../");
}

/**
 * Join a logical path without leaving its declared root.
 * @param base Directory relative to the owning layer.
 * @param value Untrusted relative path from configuration.
 * @returns Normalized POSIX path, or undefined for invalid or escaping input.
 */
function relative(base: string, value: string) {
  if (invalidRelativePath(value)) {
    return undefined;
  }

  const path = posix.join(base, value);

  return escapesRoot(path) ? undefined : path;
}

/** Expand aliases into root-qualified paths, returning undefined for cycles, unknown aliases, or invalid paths. */
function resolve(binding: Binding, aliases: Aliases) {
  const seen = new Set<string>();

  const suffix: string[] = [];

  let { layer, value } = binding;

  while (value.startsWith("@")) {
    const [name, ...parts] = value.split("/");

    if (!name) {
      return undefined;
    }

    if (seen.has(name)) {
      return undefined;
    }

    const next = aliases.get(name);
    if (!next) {
      return undefined;
    }

    seen.add(name);

    if (parts.length) {
      suffix.unshift(parts.join("/"));
    }

    ({ layer, value } = next);
  }

  const path = relative(posix.dirname(layer.file), [value, ...suffix].join("/"));

  return path && `${root(layer)}:${path}`;
}

/** Report an invalid path with the declaring layer's scope and filename. */
function invalid(layer: Layer) {
  return Result.fail({
    reason: "InvalidPath",
    sources: [formatLayerOrigin(layer)],
  });
}

/** Check names on declaration, deferring resolution so later layers can supply targets. */
function registerAliases(layer: Layer, aliases: Aliases) {
  for (const [name, value] of Object.entries(layer.config.aliases ?? {})) {
    if (!/^@[\w.-]+$/u.test(name)) {
      return false;
    }

    aliases.set(name, {
      layer,
      value,
    });
  }

  return true;
}

/** Validate aliases after all layers have had a chance to define or override a target. */
function collectDeclarations(layers: readonly Layer[]) {
  const aliases: Aliases = new Map();

  const bindings = new Map<
    string,
    {
      /** Identify the layer that supplied the effective entries for this path key. */
      layer: Layer;
      /** Supply a read-only list of unresolved paths for this key. */
      items: readonly string[];
    }
  >();

  /** Record path and source declarations with the layer that supplies their base directory. */
  function recordBindings(layer: Layer) {
    for (const [key, value] of Object.entries(layer.config.paths ?? {})) {
      bindings.set(key, {
        layer,
        items: typeof value === "string" ? [value] : value,
      });
    }

    for (const [name, source] of Object.entries(layer.config.sources ?? {})) {
      bindings.set(`sources.${name}`, {
        layer,
        items: [source.path],
      });
    }
  }

  for (const layer of layers) {
    if (!registerAliases(layer, aliases)) {
      return invalid(layer);
    }

    recordBindings(layer);
  }

  // A layer may refer to an alias declared later, so resolve only after collecting every binding.
  for (const binding of aliases.values()) {
    if (!resolve(binding, aliases)) {
      return invalid(binding.layer);
    }
  }

  return Result.succeed({
    aliases,
    bindings,
  });
}

/** Only project-relative entries may contribute to the local path list. */
function forbiddenRoot(key: string, path: string) {
  return key === "local" && !path.startsWith("project:");
}

/** Resolve every element against the same effective aliases, or reject its declaring layer. */
function resolveItems(key: string, layer: Layer, items: readonly string[], aliases: Aliases) {
  const values: string[] = [];

  for (const value of items) {
    const path = resolve(
      {
        layer,
        value,
      },
      aliases,
    );
    if (!path) {
      return invalid(layer);
    }

    if (forbiddenRoot(key, path)) {
      return invalid(layer);
    }

    values.push(path);
  }

  return Result.succeed(values);
}

/** Resolve logical roots only. Physical containment and grants belong to preflight. */
export function bindPaths(layers: readonly Layer[]) {
  const declarations = collectDeclarations(layers);
  if (Result.isFailure(declarations)) {
    return Result.fail(declarations.failure);
  }

  const { aliases, bindings } = declarations.success;

  const paths = new Map<string, string[]>();

  const origins = new Map<string, string[]>();

  for (const [name, { layer }] of aliases) {
    origins.set(`aliases.${name}`, [formatLayerOrigin(layer)]);
  }

  for (const [key, { layer, items }] of bindings) {
    const values = resolveItems(key, layer, items, aliases);
    if (Result.isFailure(values)) {
      return Result.fail(values.failure);
    }

    paths.set(key, values.success);

    origins.set(`paths.${key}`, [formatLayerOrigin(layer)]);
  }

  return Result.succeed({
    paths: layerFields(paths),
    origins: layerFields(origins),
  });
}
