import { createHash } from "node:crypto";

/**
 * Compute the content digest without adding delimiters or normalizing the input.
 * @param bytes Exact binary content or text to encode as UTF-8.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
export function sha256(
  bytes:
    /** Encode the text as UTF-8 before hashing. */
    | string
    /** Hash these exact bytes without converting them to text. */
    | Uint8Array,
) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Hash the serialized JSON representation in its existing property order.
 * @param value JSON data with an established serialization order.
 * @returns Lowercase SHA-256 hex of the JSON text. Serialization failures propagate, and a value
 * without JSON text, such as undefined or a function, throws a TypeError.
 */
export function jsonDigest(value: unknown) {
  return sha256(JSON.stringify(value));
}

/** A command property without nested keys, which the digest would miss. */
type Scalar =
  /** Text, including branded identifiers and digests. */
  | string
  /** A revision, limit or other number. Callers must pass a finite one: JSON writes others as null. */
  | number
  /** A flag. An explicit false stays in the JSON text. */
  | boolean
  /** An explicitly empty value, kept in the JSON text. */
  | null
  /** An ordered list of texts. The JSON text keeps every element, so another order is another command. */
  | readonly string[]
  /** An omitted optional value, absent from the JSON text. */
  | undefined;

/**
 * List property names in the code unit order used by stored v1 digests.
 * @param command Decoded command whose property values are scalars or lists of texts.
 * @returns A new array of the command's own property names.
 */
function keysInStoredOrder(command: Readonly<Record<string, Scalar>>) {
  return Object.keys(command).sort();
}

/**
 * Match equivalent flat v1 command payloads across clients.
 * @param command Decoded command whose property values are scalars or lists of texts.
 * @returns Lowercase SHA-256 hex of the UTF-8 JSON in sorted key order.
 */
export function commandDigest(command: Readonly<Record<string, Scalar>>) {
  // Stored v1 rows hold digests in code unit key order. Another order, such as a
  // locale-aware one, would report a repeated command as a conflicting one.
  const keys = keysInStoredOrder(command);

  // A replacer list also filters nested keys, so this is only valid for flat commands. It never
  // filters the elements of a list.
  return sha256(JSON.stringify(command, keys));
}
