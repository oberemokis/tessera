import { posix } from "node:path";
import { Result, SchemaIssue } from "effect";
import {
  findNodeAtLocation,
  getNodeValue,
  parseTree,
  printParseErrorCode,
  type Node,
  type ParseError,
} from "jsonc-parser";
import { type Configuration, decodeConfiguration } from "../core/configuration.ts";

type Location = { file: string; line: number; column: number };
type Diagnostic = Location & { reason: string };
type Path = (string | number)[];
type Layer = {
  file: string;
  config: typeof Configuration.Type;
  locate: (path: Path) => Location;
};

function location(file: string, text: string, offset: number): Location {
  const lines = text.slice(0, offset).split(/\r\n?|\n/u);
  return { file, line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

function checkKeys(node: Node): { reason: string; offset: number } | undefined {
  const keys = new Set<string>();

  for (const child of node.children ?? []) {
    if (child.type === "property") {
      const key = child.children?.[0];
      if (!key || typeof key.value !== "string")
        return { reason: "InvalidKey", offset: child.offset };

      if (key.value === "__proto__") return { reason: "UnsafeKey", offset: key.offset };
      if (keys.has(key.value)) return { reason: "DuplicateKey", offset: key.offset };

      keys.add(key.value);
    }

    const error = checkKeys(child);
    if (error) return error;
  }

  return undefined;
}

function issuePath(issue: SchemaIssue.Issue): Path {
  const first = SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues[0];

  return (first?.path ?? []).filter(
    (part): part is string | number => typeof part === "string" || typeof part === "number",
  );
}

function parseFile(file: string, text: string): Result.Result<Layer, Diagnostic> {
  try {
    return decodeSource(file, text);
  } catch (error) {
    // Recursive JSONC parsing can exhaust the stack before producing a diagnostic.
    if (error instanceof RangeError)
      return Result.fail({ ...location(file, text, 0), reason: "NestingLimit" });
    throw error;
  }
}

function decodeSource(file: string, text: string): Result.Result<Layer, Diagnostic> {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  const first = errors[0];

  // jsonc-parser can recover a usable-looking tree even after a syntax error.
  if (first)
    return Result.fail({
      ...location(file, text, first.offset),
      reason: printParseErrorCode(first.error),
    });
  if (!tree) return Result.fail({ ...location(file, text, 0), reason: "EmptyFile" });

  const invalid = checkKeys(tree);
  if (invalid)
    return Result.fail({ ...location(file, text, invalid.offset), reason: invalid.reason });

  const locate = (path: Path) =>
    location(file, text, findNodeAtLocation(tree, path)?.offset ?? tree.offset);
  const decoded = decodeConfiguration(getNodeValue(tree));

  if (Result.isFailure(decoded))
    return Result.fail({ ...locate(issuePath(decoded.failure.issue)), reason: "InvalidSetting" });

  return Result.succeed({ file, config: decoded.success, locate });
}

function importPath(file: string, name: string) {
  if (name.includes("\\") || name.includes(":") || name.includes("\0") || posix.isAbsolute(name))
    return;
  const path = posix.join(posix.dirname(file), name);

  if (path.startsWith("../") || !path.endsWith(".jsonc")) return;

  return path;
}

/** Resolve a trusted snapshot of project-relative sources. Return no layers on failure. */
export function resolveConfiguration(
  files: ReadonlyMap<string, string>,
): Result.Result<readonly Layer[], Diagnostic> {
  const active = new Set<string>();
  const ordered = new Map<string, Layer>();

  function visit(file: string, origin: Location): Diagnostic | undefined {
    if (active.has(file)) return { ...origin, reason: "Cycle" };
    if (ordered.has(file)) return;
    if (active.size >= 128) return { ...origin, reason: "ImportDepth" };

    const source = files.get(file);
    if (source === undefined) return { ...origin, reason: "MissingImport" };

    const layer = parseFile(file, source);
    if (Result.isFailure(layer)) return layer.failure;

    active.add(file);

    const { config, locate } = layer.success;
    for (const [index, name] of (config.imports ?? []).entries()) {
      const at = locate(["imports", index]);
      const path = importPath(file, name);
      if (!path) return { ...at, reason: "UnsafeImport" };

      const failure = visit(path, at);
      if (failure) return failure;
    }

    active.delete(file);
    ordered.set(file, layer.success);

    return undefined;
  }

  const file = "tessera.jsonc";
  const failure = visit(file, { file, line: 1, column: 1 });

  return failure ? Result.fail(failure) : Result.succeed([...ordered.values()]);
}
