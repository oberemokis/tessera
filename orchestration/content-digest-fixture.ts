import { webcrypto } from "node:crypto";
import { Data, Effect, Schema as S } from "effect";
import { sha256 } from "../digest.ts";
import type { Registration } from "../runtime/adapters.ts";
import { builtin, external, UnknownToolOutcome, type Bound } from "./tools.ts";

/** Choose what happens to one implementation call after it arrives. */
export type Exchange =
  /** The implementation does the work and its reply arrives. */
  | "reply"
  /** The implementation fails before it does any work. */
  | "failure"
  /** The implementation does the work, but its reply never arrives. */
  | "lost";

/** Supply the text to hash. */
const request = S.Struct({
  /** Supply the exact text, which implementations encode as UTF-8. */
  text: S.String,
});

/** Share one contract value so that both implementations accept and return the same data. */
const contract = {
  id: "content-digest",
  version: "1",
  description: "Compute the SHA-256 digest of text",
  capability: "content-digest",
  input: request,
  output: S.Struct({
    /** Receive the lowercase hexadecimal SHA-256 digest of the UTF-8 text. */
    sha256: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),
  }),
  timeoutMs: 1000,
  cache: "pure" as const,
};

/** Represent an ordinary failure whose outcome is known. */
class DigestUnavailable extends Data.TaggedError("DigestUnavailable") {}

/** Stop before any work when the exchange is a known failure. */
function requireAvailable(outcome: Exchange) {
  if (outcome === "failure") {
    throw new DigestUnavailable();
  }
}

/** Return the finished digest, or raise an unknown outcome when its reply is lost. */
function deliver(outcome: Exchange, digest: string) {
  if (outcome === "lost") {
    throw new UnknownToolOutcome();
  }

  return {
    sha256: digest,
  };
}

/** Pass the thrown error to the tool, which decides whether the outcome is known. */
function thrownError(error: unknown) {
  return error;
}

/** Describe an implementation of the shared contract without calling it. */
function register(adapter: string, implementation: Bound): Registration<Bound> {
  /** The adapter has no settings, so its name is its whole identity. */
  function identity() {
    return [adapter];
  }

  return {
    adapter,
    contract: {
      id: contract.id,
      version: contract.version,
    },
    support: {
      capabilities: [contract.capability],
      unverified: [],
      preparation: "isolated",
    },
    identity,
    implementation,
  };
}

/** Register the in-process implementation. Each call consults the exchange exactly once. */
export function builtinDigest(exchange: () => Exchange) {
  /** Defer the digest until the tool stage runs the call. */
  function hashInProcess({ text }: typeof request.Type) {
    /** Hash the text between the known failure and the lost reply. */
    function answer() {
      const outcome = exchange();

      requireAvailable(outcome);

      return deliver(outcome, sha256(text));
    }

    return Effect.try({
      try: answer,
      catch: thrownError,
    });
  }

  return register("builtin-digest", builtin(contract, hashInProcess));
}

/** Register the asynchronous WebCrypto implementation. Each call consults the exchange exactly once. */
export function webCryptoDigest(exchange: () => Exchange) {
  /** Hash the text between the known failure and the lost reply. */
  async function hashWithWebCrypto({ text }: typeof request.Type) {
    const outcome = exchange();

    requireAvailable(outcome);

    const bytes = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

    return deliver(outcome, Buffer.from(bytes).toString("hex"));
  }

  return register("webcrypto-digest", external(contract, hashWithWebCrypto));
}
