import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { isJsonArray, isJsonContainer, lookup, pointerKey } from "../memory/specifications.ts";

/** Use an empty or slash-prefixed pointer; follow each tilde with 0 or 1. */
const path = S.String.check(S.isPattern(/^(?:\/(?:[^~]|~[01])*)?$/u));

/** Specify a target pointer and any required JSON value or source pointer. */
const operation = S.Union([
  /** Provide a target pointer and JSON value for addition, replacement, or comparison. */
  S.Struct({
    /** Choose whether to add a value, replace one, or test for equality. */
    op: S.Literals([
      /** Insert an array element, set an object member, or replace the entire document. */
      "add",
      /** Overwrite the existing JSON value at the target pointer. */
      "replace",
      /** Require the target to match the expected JSON value without changing the document. */
      "test",
    ]),
    /** Specify where to add, replace, or test a JSON value. */
    path,
    /** Supply the JSON value to store or compare against the target. */
    value: S.Json,
  }),

  /** Provide source and destination pointers for copying or moving a value. */
  S.Struct({
    /** Choose copying to keep the source or moving to relocate the value. */
    op: S.Literals([
      /** Add the source value at the destination without first removing it. */
      "copy",
      /** Remove the source before adding its value at a different destination. */
      "move",
    ]),
    /** Specify where the copy or move places the value. */
    path,
    /** Point to the existing value to copy or move. */
    from: path,
  }),

  /** Request deletion by pointer without supplying a replacement value. */
  S.Struct({
    /** Select removal to delete an array element or object member. */
    op: S.Literal("remove"),
    /** Identify the existing member or element to remove, never the document root. */
    path,
  }),
]);

/** Decode the ordered list of supported patch operations before editing any value. */
const decode = S.decodeUnknownSync(S.Array(operation));

/** Receive a decoded patch step with its target and any required value or source. */
type Operation = typeof operation.Type;

/** Specify deletion alone, or supply a JSON value for addition or replacement. */
type Write =
  /** Request removal without providing a new value. */
  | {
      /** Choose deletion rather than insertion or replacement. */
      op: "remove";
    }
  /** Supply a JSON value for an addition or replacement. */
  | {
      /** Choose addition to permit new entries or replacement to require an existing one. */
      op:
        /** Insert or append an array element, or set an object member. */
        | "add"
        /** Overwrite an existing value without shifting array elements. */
        | "replace";
      /** Supply the JSON value to insert or store at the target. */
      value: S.Json;
    };

/** Return the referenced JSON value or throw if the pointer finds nothing. */
function read(root: S.Json, pointer: string) {
  const value = lookup(root, pointer);
  if (value === undefined) {
    throw Error("Missing pointer");
  }

  return value;
}

/** Return an edited array copy or throw for malformed or out-of-range indices. */
function arrayEdit(parent: S.JsonArray, key: string, change: Write) {
  const adding = change.op === "add";

  /** Only an add operation may address the position after the last element. */
  function appendsToArray() {
    return adding && key === "-";
  }

  const append = appendsToArray();

  /** The key matches neither an allowed append marker nor an unsigned, unpadded decimal index. */
  function hasInvalidArrayIndexFormat() {
    return !append && !/^(0|[1-9][0-9]*)$/u.test(key);
  }

  if (hasInvalidArrayIndexFormat()) {
    throw Error("Invalid index");
  }

  const index = append ? parent.length : Number(key);

  /** The index exceeds array length or equals it for removal or replacement. */
  function exceedsAllowedArrayIndex() {
    return index > parent.length || (!adding && index === parent.length);
  }

  if (exceedsAllowedArrayIndex()) {
    throw Error("Index out of bounds");
  }

  const next = parent.slice();

  if (change.op === "remove") {
    next.splice(index, 1);
  } else {
    next.splice(index, adding ? 0 : 1, change.value);
  }

  return next;
}

/** Return an edited object copy, rejecting removal or replacement of absent or inherited members. */
function objectEdit(parent: S.JsonObject, key: string, change: Write) {
  /** A removal or replacement targets a member the object does not own. */
  function lacksRequiredOwnMember() {
    return change.op !== "add" && !Object.hasOwn(parent, key);
  }

  if (lacksRequiredOwnMember()) {
    throw Error("Missing member");
  }

  const next = {
    ...parent,
  };

  if (change.op === "remove") {
    delete next[key];
  } else {
    Object.defineProperty(next, key, {
      value: change.value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return next;
}

/** Delete the referenced value without assigning a replacement. */
function removal(): Write {
  return {
    op: "remove",
  };
}

/** Insert a new entry, shifting later array elements. */
function addition(value: S.Json): Write {
  return {
    op: "add",
    value,
  };
}

/** Replace an existing entry without changing its array position. */
function replacement(value: S.Json): Write {
  return {
    op: "replace",
    value,
  };
}

/** Apply a change without mutating the source; reject invalid paths and root removal. */
function write(root: S.Json, pointer: string, change: Write): S.Json {
  if (pointer === "") {
    if (change.op === "remove") {
      throw Error("Document required");
    }

    return change.value;
  }

  const slash = pointer.lastIndexOf("/");

  const prefix = pointer.slice(0, slash);

  const key = pointerKey(pointer.slice(slash + 1));

  const parent = read(root, prefix);

  if (!isJsonContainer(parent)) {
    throw Error("Invalid parent");
  }

  const value = isJsonArray(parent)
    ? arrayEdit(parent, key, change)
    : objectEdit(parent, key, change);

  return write(root, prefix, replacement(value));
}

// JSON numbers compare by numeric value, including signed zero.

/** Normalize JSON for comparison so positive and negative zero compare equal. */
function comparable(value: S.Json): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** Apply one patch step, rejecting failed tests, invalid targets, missing sources, or recursive moves. */
function apply(root: S.Json, step: Operation) {
  const { path, op } = step;

  switch (op) {
    case "test":
      if (!isDeepStrictEqual(comparable(read(root, path)), comparable(step.value))) {
        throw Error("Patch test failed");
      }

      return root;
    case "move":
    case "copy": {
      const value = read(root, step.from);

      /** A move uses the same pointer for its source and destination. */
      function isSamePointerMove() {
        return op === "move" && path === step.from;
      }

      if (isSamePointerMove()) {
        return root;
      }

      /** A move targets a location strictly below its source. */
      function isMoveIntoDescendant() {
        return op === "move" && path.startsWith(step.from + "/");
      }

      if (isMoveIntoDescendant()) {
        throw Error("Recursive move");
      }

      const base = op === "move" ? write(root, step.from, removal()) : root;

      return write(base, path, addition(value));
    }
    case "remove":
      return write(root, path, removal());
    case "add":
      return write(root, path, addition(step.value));
    case "replace":
      return write(root, path, replacement(step.value));
  }
}

/** Apply decoded RFC 6902 operations privately; no partial result escapes on failure. */
export function applyPatch(source: S.Json, input: unknown) {
  let root = source;

  for (const step of decode(input)) {
    root = apply(root, step);
    // A sequence of copies can double the serialized document on each step.
    if (Buffer.byteLength(JSON.stringify(root)) > 4194304) {
      throw Error("Document too large");
    }
  }

  return structuredClone(root);
}
