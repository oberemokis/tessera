import { Result, Schema as S } from "effect";
import { visit } from "jsonc-parser";

const Id = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u));
const Mapping = S.Struct({ id: Id, path: S.NonEmptyString });
const Manifest = S.Struct({ schemaVersion: S.Literal(1), documents: S.Array(Mapping) });
const Criterion = S.Struct({ id: Id, description: S.NonEmptyString });
const Relation = S.Struct({
  type: S.Literals(["affects", "verified-by", "depends-on", "implements", "supersedes"]),
  target: Id,
  pointer: S.optionalKey(S.String),
});

const fields = {
  id: Id,
  kind: Id,
  title: S.NonEmptyString,
  status: S.Literals(["proposed", "accepted", "rejected", "superseded"]),
  relations: S.Array(Relation),
  acceptanceCriteria: S.optionalKey(S.Array(Criterion)),
  data: S.optionalKey(S.Json),
};
const Legacy = S.Struct({
  ...fields,
  schemaVersion: S.Literal(1),
  summary: S.optionalKey(S.String),
});
const Document = S.Struct({ ...fields, schemaVersion: S.Literal(2), summary: S.String });
const strict = { onExcessProperty: "error" } as const;
const manifest = S.decodeUnknownResult(Manifest, strict);
const document = S.decodeUnknownResult(S.Union([Legacy, Document]), strict);

type Files = ReadonlyMap<string, string>;
/** Normalized source used internally by trusted snapshot consumers. */
export type Entry = { path: string; value: typeof Document.Type };
type Catalog = ReadonlyMap<string, Entry>;

/** Allow only if the caller may receive the entire requested subtree. */
export type Authorize = (request: { id: string; path: string; pointer: string }) => boolean;

// JSON.parse alone silently keeps the last spelling of a duplicated member.
function validStructure(text: string) {
  const stack: Set<string>[] = [];
  let unique = true;
  let depth = 0;

  function enter() {
    if (++depth > 128) throw new RangeError("Specification nesting limit");
  }

  function leave() {
    depth--;
  }

  visit(text, {
    onArrayBegin: enter,
    onArrayEnd: leave,
    onObjectBegin() {
      enter();
      stack.push(new Set());
    },
    onObjectProperty(key) {
      const keys = stack.at(-1);
      if (keys?.has(key)) unique = false;
      keys?.add(key);
    },
    onObjectEnd() {
      stack.pop();
      leave();
    },
  });

  return unique;
}

function source(files: Files, path: string) {
  const text = files.get(path);
  if (text === undefined) return Result.fail({ reason: "Missing", path });

  try {
    const value: unknown = JSON.parse(text);
    if (!validStructure(text)) return Result.fail({ reason: "Json", path });

    return Result.succeed(value);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError)
      return Result.fail({ reason: "Json", path });
    throw error;
  }
}

function canonical(path: string) {
  if (!path.endsWith(".json") || /[:\\\0]/u.test(path)) return false;

  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function load(files: Files, { id, path }: typeof Mapping.Type) {
  return Result.gen(function* () {
    if (!canonical(path)) return yield* Result.fail({ reason: "Path", path });

    const decoded = document(yield* source(files, path));
    if (Result.isFailure(decoded)) return yield* Result.fail({ reason: "Document", path });

    const doc = decoded.success;
    if (doc.id !== id) return yield* Result.fail({ reason: "Identity", path });

    const value: typeof Document.Type = { ...doc, schemaVersion: 2, summary: doc.summary ?? "" };

    return { path, value };
  });
}

function collect(files: Files) {
  return Result.gen(function* () {
    const decoded = manifest(yield* source(files, "manifest.json"));
    if (Result.isFailure(decoded)) return yield* Result.fail({ reason: "Manifest" });

    const entries = new Map<string, Entry>();
    const ids = new Set<string>();
    const paths = new Set<string>();

    for (const mapping of decoded.success.documents) {
      const { id, path } = mapping;
      if (ids.has(id) || paths.has(path)) return yield* Result.fail({ reason: "Duplicate", id });
      ids.add(id);
      paths.add(path);

      const entry = yield* load(files, mapping);
      for (const criterion of entry.value.acceptanceCriteria ?? []) {
        if (ids.has(criterion.id))
          return yield* Result.fail({ reason: "Duplicate", id: criterion.id });
        ids.add(criterion.id);
      }

      entries.set(id, entry);
    }

    return entries;
  });
}

function isArray(value: S.Json): value is S.JsonArray {
  return Array.isArray(value);
}

function member(value: S.Json, key: string): S.Json | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (!Object.hasOwn(value, key)) return undefined;

  if (isArray(value)) {
    if (!/^(0|[1-9][0-9]*)$/u.test(key)) return undefined;

    return value[Number(key)];
  }

  return value[key];
}

/** Resolve a plain pointer in an already validated JSON value. */
export function lookup(root: S.Json, pointer: string) {
  if (pointer === "") return root;
  if (!pointer.startsWith("/") || /~(?![01])/u.test(pointer)) return undefined;

  let value: S.Json | undefined = root;
  for (const token of pointer.slice(1).split("/")) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    value = member(value, key);
    if (value === undefined) return undefined;
  }

  return value;
}

function brokenReference(entries: Catalog) {
  for (const [id, { value }] of entries) {
    for (const { target, pointer } of value.relations) {
      const destination = entries.get(target);
      if (!destination || lookup(destination.value, pointer ?? "") === undefined)
        return { id, target };
    }
  }

  return undefined;
}

function reader(entries: Catalog, authorize: Authorize) {
  return (id: string, pointer: string) => {
    const entry = entries.get(id);
    if (
      !entry ||
      typeof pointer !== "string" ||
      authorize({ id, path: entry.path, pointer }) !== true
    )
      return Result.fail({ reason: "Unavailable" });

    const value = lookup(entry.value, pointer);
    if (value === undefined) return Result.fail({ reason: "Pointer" });

    return Result.succeed(structuredClone(value));
  };
}

/** Validate a trusted repository snapshot as a set before exposing exact, live-authorized reads. */
export function openSpecifications(files: Files, authorize: Authorize) {
  return Result.map(validatedCatalog(files), (entries) => reader(entries, authorize));
}

/** Internal trusted input for snapshot indexing, before caller-specific projection. */
export function validatedCatalog(files: Files) {
  return Result.gen(function* () {
    const entries = yield* collect(files);
    const broken = brokenReference(entries);
    if (broken) return yield* Result.fail({ reason: "Reference", ...broken });

    return entries;
  });
}
