import { Result, Schema as S } from "effect";
import { visit } from "jsonc-parser";

/** Use ASCII letters or digits, allowing dots, underscores and hyphens after the first character. */
const Id = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u));

/** Pair a document identifier with a nonempty file path. */
const Mapping = S.Struct({
  /** Supply the identifier the mapped document must match. */
  id: Id,
  /** Supply a nonempty path to the document file. */
  path: S.NonEmptyString,
});

/** Supply manifest version 1 and a list of document mappings. */
const Manifest = S.Struct({
  /** Use version 1 for the manifest format. */
  schemaVersion: S.Literal(1),
  /** List document identifiers and their corresponding file paths. */
  documents: S.Array(Mapping),
});

/** Pair an acceptance criterion identifier with a nonempty description. */
const Criterion = S.Struct({
  /** Supply a criterion identifier unique across all documents and criteria. */
  id: Id,
  /** Describe the acceptance criterion with a nonempty string. */
  description: S.NonEmptyString,
});

/** Specify a relation type, target document identifier and optional JSON pointer. */
const Relation = S.Struct({
  /** Classify the relation as impact, verification, dependency, implementation or replacement. */
  type: S.Literals([
    /** The source specification affects the target specification. */
    "affects",
    /** The target specification verifies the source specification. */
    "verified-by",
    /** The source specification depends on the target specification. */
    "depends-on",
    /** The source specification implements the target specification. */
    "implements",
    /** The source specification replaces the target specification. */
    "supersedes",
  ]),

  /** Identify the document that the relation targets. */
  target: Id,

  /** Optionally point within the target document; omission selects its root. */
  pointer: S.optionalKey(S.String),
});

/** Supply identifier, kind, title, status and relations, with optional acceptance criteria and JSON data. */
const fields = {
  /** Use the same document identifier as the manifest mapping. */
  id: Id,

  /** Supply a valid identifier for the document's kind. */
  kind: Id,

  /** Give the document a nonempty title. */
  title: S.NonEmptyString,

  /** Choose proposed, accepted, rejected or superseded as the document's status. */
  status: S.Literals([
    /** Identify a proposal still awaiting a decision. */
    "proposed",
    /** Record a decision to accept the specification. */
    "accepted",
    /** Record a decision to reject the specification. */
    "rejected",
    /** Indicate that another specification replaces this one. */
    "superseded",
  ]),

  /** Supply a list of outgoing document relations, which may be empty. */
  relations: S.Array(Relation),

  /** Optionally list the document's acceptance criteria. */
  acceptanceCriteria: S.optionalKey(S.Array(Criterion)),

  /** Optionally include any JSON value as document data. */
  data: S.optionalKey(S.Json),
};

/** Supply a version 1 document with an optional summary. */
const Legacy = S.Struct({
  /** Include the shared document details, with optional acceptance criteria and data. */
  ...fields,

  /** Use version 1 to identify a legacy document. */
  schemaVersion: S.Literal(1),

  /** The loader uses an empty string when you omit the summary. */
  summary: S.optionalKey(S.String),
});

/** Supply a version 2 document with a required summary string. */
const Document = S.Struct({
  /** Include the identifier, kind, title, status and relations common to both versions. */
  ...fields,
  /** Use version 2 to identify the current document format. */
  schemaVersion: S.Literal(2),
  /** Supply a summary string, which may be empty. */
  summary: S.String,
});

const strict = {
  onExcessProperty: "error",
} as const;

/** Validate the specification manifest without allowing extra keys. */
const manifest = S.decodeUnknownResult(Manifest, strict);

/** Accept only strict legacy or current specification documents. */
const document = S.decodeUnknownResult(
  S.Union([
    /** Submit version 1 documents without extra properties; the summary remains optional. */
    Legacy,
    /** Submit version 2 documents with a summary and no extra properties. */
    Document,
  ]),
  strict,
);

/** Supply a read-only mapping from file paths to textual file contents. */
type Files = ReadonlyMap<string, string>;

/** Normalized source used internally by trusted snapshot consumers. */
export type Entry = {
  /** Receive the source file path of the normalized document. */
  path: string;
  /** Receive a version 2 document with a summary, even for legacy input. */
  value: typeof Document.Type;
};

/** Receive a read-only mapping from document identifiers to normalized entries. */
type Catalog = ReadonlyMap<string, Entry>;

/** Allow only if the caller may receive the entire requested subtree. */
export type Authorize = (request: {
  /** The authorization callback receives the requested document's identifier. */
  id: string;
  /** The authorization callback receives the document's source file path. */
  path: string;
  /** The pointer identifies the entire subtree the caller requests. */
  pointer: string;
}) => boolean;

// JSON.parse alone silently keeps the last spelling of a duplicated member.

/** Return false for duplicate keys within objects; throw beyond 128 nesting levels. */
function validStructure(text: string) {
  const stack: Set<string>[] = [];

  let unique = true;
  let depth = 0;

  /** Increase nesting depth and throw a range error above 128 levels. */
  function enter() {
    if (++depth > 128) {
      throw new RangeError("Specification nesting limit");
    }
  }

  /** Decrease nesting depth when an array or object ends. */
  function leave() {
    depth--;
  }

  visit(text, {
    onArrayBegin: enter,
    onArrayEnd: leave,

    /** Count another nesting level and start tracking the object's keys. */
    onObjectBegin() {
      enter();

      stack.push(new Set());
    },

    /** Record the key and flag duplicates within the current object. */
    onObjectProperty(key) {
      const keys = stack.at(-1);

      if (keys?.has(key)) {
        unique = false;
      }

      keys?.add(key);
    },

    /** Discard the current object's keys and decrease nesting depth. */
    onObjectEnd() {
      stack.pop();

      leave();
    },
  });

  return unique;
}

/** Name the specification file absent from the source snapshot. */
function missingSource(path: string) {
  return {
    reason: "Missing",
    path,
  };
}

/** Identify malformed JSON without exposing its contents. */
function invalidJson(path: string) {
  return {
    reason: "Json",
    path,
  };
}

/** Parse file contents or report missing files, malformed JSON, duplicate keys or excessive nesting. */
function source(files: Files, path: string) {
  const text = files.get(path);
  if (text === undefined) {
    return Result.fail(missingSource(path));
  }

  try {
    const value: unknown = JSON.parse(text);
    if (!validStructure(text)) {
      return Result.fail(invalidJson(path));
    }

    return Result.succeed(value);
  } catch (error) {
    /** JSON parsing or structural validation raised a syntax or range error. */
    function isSyntaxOrRangeError() {
      return error instanceof SyntaxError || error instanceof RangeError;
    }

    if (isSyntaxOrRangeError()) {
      return Result.fail(invalidJson(path));
    }

    throw error;
  }
}

/**
 * Check the portable spelling of a repository JSON path.
 * @param path Path recorded in the specification catalog.
 * @returns True for slash-separated JSON paths without empty or traversal segments.
 */
function canonical(path: string) {
  /** The path lacks the .json suffix or contains a colon, backslash or null character. */
  function hasInvalidSuffixOrCharacter() {
    return !path.endsWith(".json") || /[:\\\0]/u.test(path);
  }

  if (hasInvalidSuffixOrCharacter()) {
    return false;
  }

  /** Accept any nonempty segment except a single dot or two dots. */
  function isOrdinaryPathSegment(part: string) {
    return part !== "" && part !== "." && part !== "..";
  }

  return path.split("/").every(isOrdinaryPathSegment);
}

/** Reject a noncanonical path before reading the file. */
function unsafePath(path: string) {
  return {
    reason: "Path",
    path,
  };
}

/** Identify the file that failed specification decoding. */
function invalidDocument(path: string) {
  return {
    reason: "Document",
    path,
  };
}

/** Report a document whose ID differs from its manifest entry. */
function mismatchedIdentity(path: string) {
  return {
    reason: "Identity",
    path,
  };
}

/** Load and normalize a mapped document, rejecting invalid paths, contents or mismatched identifiers. */
function load(files: Files, { id, path }: typeof Mapping.Type) {
  /** Return the path and version 2 document, defaulting missing summaries to empty strings. */
  return Result.gen(function* () {
    if (!canonical(path)) {
      return yield* Result.fail(unsafePath(path));
    }

    const decoded = document(yield* source(files, path));
    if (Result.isFailure(decoded)) {
      return yield* Result.fail(invalidDocument(path));
    }

    const doc = decoded.success;
    if (doc.id !== id) {
      return yield* Result.fail(mismatchedIdentity(path));
    }

    const value: typeof Document.Type = {
      ...doc,
      schemaVersion: 2,
      summary: doc.summary ?? "",
    };

    return {
      path,
      value,
    };
  });
}

/** Reject an invalid catalog before resolving any document. */
function invalidManifest() {
  return {
    reason: "Manifest",
  };
}

/** Identify the repeated document or criterion ID. */
function duplicateEntry(id: string) {
  return {
    reason: "Duplicate",
    id,
  };
}

/** Decode the mappings before opening any document; preserve source failures separately. */
function manifestEntries(files: Files) {
  /** Return the mappings in their declared order so the first failure stays deterministic. */
  return Result.gen(function* () {
    const decoded = manifest(yield* source(files, "manifest.json"));
    if (Result.isFailure(decoded)) {
      return yield* Result.fail(invalidManifest());
    }

    return decoded.success.documents;
  });
}

/** Reserve criterion identifiers in the same namespace as all document identifiers. */
function registerCriteria(ids: Set<string>, entry: Entry) {
  for (const criterion of entry.value.acceptanceCriteria ?? []) {
    if (ids.has(criterion.id)) {
      return Result.fail(duplicateEntry(criterion.id));
    }

    ids.add(criterion.id);
  }

  return Result.succeed(undefined);
}

/** Build a document catalog or report the first manifest, document or uniqueness failure. */
function collect(files: Files) {
  /** Load manifest entries, rejecting repeated paths and identifier collisions across documents and criteria. */
  return Result.gen(function* () {
    const mappings = yield* manifestEntries(files);

    const entries = new Map<string, Entry>();

    const ids = new Set<string>();

    const paths = new Set<string>();

    for (const mapping of mappings) {
      const { id, path } = mapping;

      /** The mapping reuses a document or criterion identifier or a document path. */
      function reusesIdentifierOrPath() {
        return ids.has(id) || paths.has(path);
      }

      if (reusesIdentifierOrPath()) {
        return yield* Result.fail(duplicateEntry(id));
      }

      ids.add(id);

      paths.add(path);

      const entry = yield* load(files, mapping);

      yield* registerCriteria(ids, entry);

      entries.set(id, entry);
    }

    return entries;
  });
}

/** JSON values with addressable children. */
type JsonContainer =
  /** Address members by their decoded property names. */
  | S.JsonObject
  /** Address elements by their zero-based indices. */
  | S.JsonArray;

/**
 * Narrow decoded JSON before looking up or modifying a child.
 * @param value Parsed JSON value, including null.
 * @returns True for arrays and objects, including empty containers.
 */
export function isJsonContainer(value: S.Json): value is JsonContainer {
  return value !== null && typeof value === "object";
}

/**
 * Narrow a decoded JSON container before accessing array indices.
 * @param value Parsed JSON value.
 * @returns True for arrays, including empty arrays.
 */
export function isJsonArray(value: S.Json): value is S.JsonArray {
  return Array.isArray(value);
}

/**
 * Decode a single token after splitting an RFC 6901 pointer on literal slashes.
 * @param token Escaped path segment without its leading slash.
 * @returns The corresponding property name or index text.
 */
export function pointerKey(token: string) {
  // Reversing the replacements would decode ~01 twice and address the wrong member.
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** Read own properties or valid array indices, returning undefined otherwise. */
function member(
  value: S.Json,
  key: string,
):
  /** Receive the selected JSON member, including null. */
  | S.Json
  /** Receive undefined for missing properties, invalid array indices or primitive values. */
  | undefined {
  if (!isJsonContainer(value)) {
    return undefined;
  }

  if (!Object.hasOwn(value, key)) {
    return undefined;
  }

  if (isJsonArray(value)) {
    if (!/^(0|[1-9][0-9]*)$/u.test(key)) {
      return undefined;
    }

    return value[Number(key)];
  }

  return value[key];
}

/**
 * Resolve a JSON Pointer against a decoded document.
 * @param root Document to inspect.
 * @param pointer RFC 6901 pointer; an empty string selects the document.
 * @returns The selected value, or undefined for invalid syntax or a missing member.
 */
export function lookup(root: S.Json, pointer: string) {
  if (pointer === "") {
    return root;
  }

  /** The pointer lacks a leading slash or contains an invalid tilde escape. */
  function hasInvalidPointerSyntax() {
    return !pointer.startsWith("/") || /~(?![01])/u.test(pointer);
  }

  if (hasInvalidPointerSyntax()) {
    return undefined;
  }

  let value:
    /** Pointer traversal starts at the root and retains each resolved JSON value. */
    | S.Json
    /** A missing member or invalid array index stops pointer traversal. */
    | undefined = root;

  for (const token of pointer.slice(1).split("/")) {
    const key = pointerKey(token);

    value = member(value, key);
    if (value === undefined) {
      return undefined;
    }
  }

  return value;
}

/** Return the first broken relation's source and target identifiers, or undefined. */
function brokenReference(entries: Catalog) {
  for (const [id, { value }] of entries) {
    for (const { target, pointer } of value.relations) {
      const destination = entries.get(target);

      /** The target document does not exist or the pointer fails to resolve. */
      function hasUnresolvedDestination() {
        return !destination || lookup(destination.value, pointer ?? "") === undefined;
      }

      if (hasUnresolvedDestination()) {
        return {
          id,
          target,
        };
      }
    }
  }

  return undefined;
}

/** Give unavailable and unauthorized entries the same public failure. */
function unavailableEntry() {
  return {
    reason: "Unavailable",
  };
}

/** Reject a pointer that does not resolve in the authorized document. */
function invalidPointer() {
  return {
    reason: "Pointer",
  };
}

/** Create a reader that requires fresh authorization before resolving each pointer. */
function reader(entries: Catalog, authorize: Authorize) {
  return (
    /** Return a cloned subtree or distinguish unavailable requests from failed pointer lookups. */
    function readAuthorizedSubtree(id: string, pointer: string) {
      const entry = entries.get(id);

      if (!entry) {
        return Result.fail(unavailableEntry());
      }

      /** Reject non-string input before consulting the live policy; validate syntax only after access. */
      function canReadPointer(path: string) {
        return (
          typeof pointer === "string" &&
          authorize({
            id,
            path,
            pointer,
          }) === true
        );
      }

      if (!canReadPointer(entry.path)) {
        return Result.fail(unavailableEntry());
      }

      // A pointer error before authorization would reveal a hidden document's structure.
      const value = lookup(entry.value, pointer);
      if (value === undefined) {
        return Result.fail(invalidPointer());
      }

      // A consumer must not be able to mutate the catalog for later readers.
      return Result.succeed(structuredClone(value));
    }
  );
}

/** Validate a trusted repository snapshot as a set before exposing exact, live-authorized reads. */
export function openSpecifications(files: Files, authorize: Authorize) {
  /** Create a reader that consults the supplied authorization policy at read time. */
  function createCatalogReader(entries: Catalog) {
    return reader(entries, authorize);
  }

  return Result.map(validatedCatalog(files), createCatalogReader);
}

/** Name both ends of a relation that cannot be resolved. */
function brokenRelation(broken: NonNullable<ReturnType<typeof brokenReference>>) {
  return {
    reason: "Reference",
    ...broken,
  };
}

/** Internal trusted input for snapshot indexing, before caller-specific projection. */
export function validatedCatalog(files: Files) {
  /** Return the catalog or report the first broken relation's source and target. */
  return Result.gen(function* () {
    const entries = yield* collect(files);

    const broken = brokenReference(entries);
    if (broken) {
      return yield* Result.fail(brokenRelation(broken));
    }

    return entries;
  });
}
