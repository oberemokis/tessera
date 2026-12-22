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

/** A source location identifies a file by one-based line and column numbers. */
type Location = {
  /** The path names the configuration file containing this position. */
  file: string;
  /** The line number counts from one within the file. */
  line: number;
  /** The column counts UTF-16 code units from one within the line. */
  column: number;
};

/** A diagnostic pairs a failure reason with its source location. */
type Diagnostic = Location & {
  /** The reason identifies why configuration loading failed. */
  reason: string;
};

/** A configuration path follows object keys and array indices in order. */
type Path =
  /** A string selects an object property by name. */
  (
    | string
    /** A number selects an array element by index. */
    | number
  )[];

/** Each layer pairs decoded settings with their source file and location lookup. */
type Layer = {
  /** The file path identifies the source of this configuration layer. */
  file: string;

  /** Callers receive the settings decoded from this layer's file. */
  config: typeof Configuration.Type;

  /** Callers supply a configuration path and receive its source location. */
  locate: (path: Path) => Location;
};

/**
 * Translate a parser offset into a location for diagnostics.
 * @param file Source name to report.
 * @param text Original source with its line endings intact.
 * @param offset Zero-based UTF-16 position in the source.
 * @returns Filename and one-based line and column.
 */
function location(file: string, text: string, offset: number): Location {
  const lines = text.slice(0, offset).split(/\r\n?|\n/u);

  return {
    file,
    line: lines.length,
    column: (lines.at(-1)?.length ?? 0) + 1,
  };
}

/** Locate a property without a string key. */
function malformedKey(offset: number) {
  return {
    reason: "InvalidKey",
    offset,
  };
}

/** Keep the location of a forbidden property name. */
function unsafeKey(offset: number) {
  return {
    reason: "UnsafeKey",
    offset,
  };
}

/** Locate the later occurrence of a repeated key. */
function duplicateKey(offset: number) {
  return {
    reason: "DuplicateKey",
    offset,
  };
}

/** Record a property name only after rejecting malformed, unsafe and repeated keys. */
function registerProperty(property: Node, keys: Set<string>) {
  const key = property.children?.[0];

  /** A string name is required before checking prototype safety or uniqueness. */
  function hasStringKey(
    candidate: typeof key,
  ): candidate is NonNullable<typeof key> & Record<"value", string> {
    return !!candidate && typeof candidate.value === "string";
  }

  if (!hasStringKey(key)) {
    return malformedKey(property.offset);
  }

  if (key.value === "__proto__") {
    return unsafeKey(key.offset);
  }

  if (keys.has(key.value)) {
    return duplicateKey(key.offset);
  }

  keys.add(key.value);

  return undefined;
}

/** Report the first invalid, unsafe, or duplicate key and its offset. */
function checkKeys(node: Node):
  /** A key error pairs its reason with the offending source offset. */
  | {
      /** The reason distinguishes malformed keys, unsafe prototype keys, and duplicates. */
      reason: string;
      /** The offset locates the offending key or malformed property. */
      offset: number;
    }
  /** No diagnostic means all keys in the subtree passed validation. */
  | undefined {
  const keys = new Set<string>();

  for (const child of node.children ?? []) {
    if (child.type === "property") {
      const issue = registerProperty(child, keys);
      if (issue) {
        return issue;
      }
    }

    const error = checkKeys(child);
    if (error) {
      return error;
    }
  }

  return undefined;
}

/**
 * Extract a JSONC location from the first validation issue.
 * @param issue Schema diagnostic for a decoded layer.
 * @returns String keys and numeric indices, or an empty path for a root issue.
 */
function issuePath(issue: SchemaIssue.Issue): Path {
  const first = SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues[0];

  const path = first?.path ?? [];

  /** Symbols and other diagnostic metadata cannot address a JSONC value. */
  function isKeyOrIndex(part: (typeof path)[number]): part is Path[number] {
    return typeof part === "string" || typeof part === "number";
  }

  return path.filter(isKeyOrIndex);
}

/** Report a parser recursion failure at the start of the source. */
function nestingLimit(origin: Location): Diagnostic {
  return {
    ...origin,
    reason: "NestingLimit",
  };
}

/** Parse a layer, reporting range errors as nesting failures at file start. */
function parseFile(file: string, text: string): Result.Result<Layer, Diagnostic> {
  try {
    return decodeSource(file, text);
  } catch (error) {
    // Recursive JSONC parsing can exhaust the stack before producing a diagnostic.
    if (error instanceof RangeError) {
      return Result.fail(nestingLimit(location(file, text, 0)));
    }

    throw error;
  }
}

/** Report an empty configuration at its start. */
function emptySource(origin: Location): Diagnostic {
  return {
    ...origin,
    reason: "EmptyFile",
  };
}

/** Preserve the decoded issue location without exposing its value. */
function invalidSetting(origin: Location): Diagnostic {
  return {
    ...origin,
    reason: "InvalidSetting",
  };
}

/** Translate the first JSONC parser error into a stable diagnostic. */
function syntaxFailure(origin: Location, error: ParseError["error"]): Diagnostic {
  return {
    ...origin,
    reason: printParseErrorCode(error),
  };
}

/** Attach the rejected property's location without echoing its name or value. */
function keyFailure(origin: Location, reason: string): Diagnostic {
  return {
    ...origin,
    reason,
  };
}

/** Retain the source lookup for later diagnostics on decoded values. */
function decodedLayer(file: string, config: Layer["config"], locate: Layer["locate"]): Layer {
  return {
    file,
    config,
    locate,
  };
}

/** Decode a JSONC layer or return the first diagnostic with its location. */
function decodeSource(file: string, text: string): Result.Result<Layer, Diagnostic> {
  const errors: ParseError[] = [];

  const tree = parseTree(text, errors, {
    allowTrailingComma: true,
  });

  const first = errors[0];

  // jsonc-parser can recover a usable-looking tree even after a syntax error.
  if (first) {
    return Result.fail(syntaxFailure(location(file, text, first.offset), first.error));
  }

  if (!tree) {
    return Result.fail(emptySource(location(file, text, 0)));
  }

  const invalid = checkKeys(tree);
  if (invalid) {
    return Result.fail(keyFailure(location(file, text, invalid.offset), invalid.reason));
  }

  /** Locate a setting by path, falling back to the document root. */
  const locate = (path: Path) =>
    location(file, text, findNodeAtLocation(tree, path)?.offset ?? tree.offset);

  const decoded = decodeConfiguration(getNodeValue(tree));

  if (Result.isFailure(decoded)) {
    return Result.fail(invalidSetting(locate(issuePath(decoded.failure.issue))));
  }

  return Result.succeed(decodedLayer(file, decoded.success, locate));
}

/**
 * Resolve a project-relative JSONC import using POSIX path rules.
 * @param file Configuration file declaring the import.
 * @param name Import path as written by the author.
 * @returns Normalized project path, or undefined for unsupported or escaping imports.
 */
function importPath(file: string, name: string) {
  /** The import name is absolute or contains a backslash, colon, or null character. */
  function hasForbiddenImportSyntax() {
    return (
      name.includes("\\") || name.includes(":") || name.includes("\0") || posix.isAbsolute(name)
    );
  }

  if (hasForbiddenImportSyntax()) {
    return;
  }

  const path = posix.join(posix.dirname(file), name);

  /** The normalized path escapes the project or lacks the .jsonc suffix. */
  function isExternalOrNonJsonc() {
    return path.startsWith("../") || !path.endsWith(".jsonc");
  }

  if (isExternalOrNonJsonc()) {
    return;
  }

  return path;
}

/** Attribute an import cycle to the edge that closes it. */
function cyclicImport(origin: Location): Diagnostic {
  return {
    ...origin,
    reason: "Cycle",
  };
}

/** Locate the import that exceeded the nesting limit. */
function importDepthExceeded(origin: Location): Diagnostic {
  return {
    ...origin,
    reason: "ImportDepth",
  };
}

/** Blame the importing line for an unresolved file. */
function missingImport(origin: Location): Diagnostic {
  return {
    ...origin,
    reason: "MissingImport",
  };
}

/** Keep rejected paths private and report their declaration. */
function unsafeImport(origin: Location): Diagnostic {
  return {
    ...origin,
    reason: "UnsafeImport",
  };
}

/** Resolve a trusted snapshot of project-relative sources. Return no layers on failure. */
export function resolveConfiguration(
  files: ReadonlyMap<string, string>,
): Result.Result<readonly Layer[], Diagnostic> {
  const active = new Set<string>();

  const ordered = new Map<string, Layer>();

  /** Resolve each import relative to its declaring file and report the first failing location. */
  function visitImports(file: string, { config, locate }: Layer) {
    for (const [index, name] of (config.imports ?? []).entries()) {
      const at = locate(["imports", index]);

      const path = importPath(file, name);
      if (!path) {
        return unsafeImport(at);
      }

      const failure = visit(path, at);
      if (failure) {
        return failure;
      }
    }

    return undefined;
  }

  /** Traverse imports up to 128 active files, skipping resolved files and reporting failures. */
  function visit(
    file: string,
    origin: Location,
  ):
    /** A diagnostic locates and explains the first failure in the import chain. */
    | Diagnostic
    /** The visit found no errors or encountered an already resolved file. */
    | undefined {
    if (active.has(file)) {
      return cyclicImport(origin);
    }

    if (ordered.has(file)) {
      return;
    }

    if (active.size >= 128) {
      return importDepthExceeded(origin);
    }

    const source = files.get(file);
    if (source === undefined) {
      return missingImport(origin);
    }

    const layer = parseFile(file, source);
    if (Result.isFailure(layer)) {
      return layer.failure;
    }

    // Keep this file active until every dependency is resolved so back edges report cycles.
    active.add(file);

    const failure = visitImports(file, layer.success);
    if (failure) {
      return failure;
    }

    active.delete(file);

    ordered.set(file, layer.success);

    return undefined;
  }

  const file = "tessera.jsonc";

  const failure = visit(file, {
    file,
    line: 1,
    column: 1,
  });

  return failure ? Result.fail(failure) : Result.succeed([...ordered.values()]);
}
