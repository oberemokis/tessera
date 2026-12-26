import { createHmac } from "node:crypto";
import { jsonDigest } from "../digest.ts";
import { redactCredentials } from "./log-excerpt.ts";

/** Detect a text in which a known form of a credential is replaced before it is recorded. */
function hidesCredential(body: string) {
  return redactCredentials(body) !== body;
}

/**
 * Digest an entry with a text that someone wrote. The plain digest of a text with a replaced
 * credential would confirm a guess of the credential, so only the key can reproduce that digest.
 * @param entry Decoded fields of the entry, including the original text.
 * @param body Original text of the entry.
 * @param key Secret key. Digests of a hidden text are comparable only under the same key.
 * @returns Lowercase SHA-256 hex of the entry, or its HMAC-SHA-256 if the text hides a credential.
 */
export function citedDigest(entry: unknown, body: string, key: Uint8Array) {
  const digest = jsonDigest(entry);

  if (!hidesCredential(body)) {
    return digest;
  }

  return createHmac("sha256", key).update(digest).digest("hex");
}
