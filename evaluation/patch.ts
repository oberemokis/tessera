import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { lookup } from "../memory/specifications.ts";

const path = S.String.check(S.isPattern(/^(?:\/(?:[^~]|~[01])*)?$/u));
const operation = S.Union([
  S.Struct({ op: S.Literals(["add", "replace", "test"]), path, value: S.Json }),
  S.Struct({ op: S.Literals(["copy", "move"]), path, from: path }),
  S.Struct({ op: S.Literal("remove"), path }),
]);
const decode = S.decodeUnknownSync(S.Array(operation));
type Operation = typeof operation.Type;
type Write = { op: "remove" } | { op: "add" | "replace"; value: S.Json };

function read(root: S.Json, pointer: string) {
  const value = lookup(root, pointer);
  if (value === undefined) throw Error("Missing pointer");

  return value;
}

function arrayEdit(parent: S.JsonArray, key: string, change: Write) {
  const adding = change.op === "add";
  const append = adding && key === "-";
  if (!append && !/^(0|[1-9][0-9]*)$/u.test(key)) throw Error("Invalid index");

  const index = append ? parent.length : Number(key);
  if (index > parent.length || (!adding && index === parent.length))
    throw Error("Index out of bounds");

  const next = parent.slice();
  if (change.op === "remove") next.splice(index, 1);
  else next.splice(index, adding ? 0 : 1, change.value);

  return next;
}

function objectEdit(parent: S.JsonObject, key: string, change: Write) {
  if (change.op !== "add" && !Object.hasOwn(parent, key)) throw Error("Missing member");

  const next = { ...parent };
  if (change.op === "remove") delete next[key];
  else
    Object.defineProperty(next, key, {
      value: change.value,
      enumerable: true,
      configurable: true,
      writable: true,
    });

  return next;
}

function array(value: S.Json): value is S.JsonArray {
  return Array.isArray(value);
}

function write(root: S.Json, pointer: string, change: Write): S.Json {
  if (pointer === "") {
    if (change.op === "remove") throw Error("Document required");

    return change.value;
  }

  const slash = pointer.lastIndexOf("/");
  const prefix = pointer.slice(0, slash);
  const key = pointer
    .slice(slash + 1)
    .replaceAll("~1", "/")
    .replaceAll("~0", "~");
  const parent = read(root, prefix);
  if (!parent || typeof parent !== "object") throw Error("Invalid parent");

  const value = array(parent) ? arrayEdit(parent, key, change) : objectEdit(parent, key, change);

  return write(root, prefix, { op: "replace", value });
}

// JSON numbers compare by numeric value, including signed zero.
function comparable(value: S.Json): unknown {
  return JSON.parse(JSON.stringify(value));
}

function apply(root: S.Json, step: Operation) {
  const { path, op } = step;
  switch (op) {
    case "test":
      if (!isDeepStrictEqual(comparable(read(root, path)), comparable(step.value)))
        throw Error("Patch test failed");

      return root;
    case "move":
    case "copy": {
      const value = read(root, step.from);
      if (op === "move" && path === step.from) return root;
      if (op === "move" && path.startsWith(step.from + "/")) throw Error("Recursive move");

      const base = op === "move" ? write(root, step.from, { op: "remove" }) : root;

      return write(base, path, { op: "add", value });
    }
    case "remove":
      return write(root, path, { op });
    default:
      return write(root, path, { op, value: step.value });
  }
}

/** Apply decoded RFC 6902 operations privately; no partial result escapes on failure. */
export function applyPatch(source: S.Json, input: unknown) {
  let root = source;
  for (const step of decode(input)) {
    root = apply(root, step);
    // A sequence of copies can double the serialized document on each step.
    if (Buffer.byteLength(JSON.stringify(root)) > 4194304) throw Error("Document too large");
  }

  return structuredClone(root);
}
