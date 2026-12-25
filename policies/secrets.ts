import { Context, Data, Effect, Schema } from "effect";

/** Aliases start with a-z, then allow 0-63 lowercase ASCII letters, digits, underscores, or hyphens. */
const id = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/u));

/** Callers pair a secret alias with either harness or runtime ownership. */
export const SecretReference = Schema.Struct({
  /** The owner determines whether the harness or runtime manages the credential. */
  owner: Schema.Literals([
    /** Harness ownership directs the provider to resolve and deliver the secret locally. */
    "harness",
    /** Runtime ownership leaves credential resolution to the runtime. */
    "runtime",
  ]),
  /** Callers supply the provider's alias instead of a secret value. */
  id,
});

/** Only provider aliases belong in durable settings. */
export type SecretReference = typeof SecretReference.Type;

/** Stable codes never carry rejected input, subprocess output or downstream causes. */
export class SecretFailure extends Data.TaggedError("SecretFailure")<{
  /** Callers receive a failure code without rejected input, subprocess output, or underlying errors. */
  readonly reason:
    /** Invalid indicates a malformed reference or unexpected properties. */
    | "invalid"
    /** Missing indicates an unregistered alias or an absent or empty secret. */
    | "missing"
    /** Denied means authorization failed or did not explicitly grant access. */
    | "denied"
    /** Unavailable means the provider encountered an error reading the bound secret. */
    | "unavailable"
    /** Consumer indicates that the trusted adapter failed during secret delivery. */
    | "consumer";
}> {}

/** Accept only a declared secret reference before looking up its value. */
const decode = Schema.decodeUnknownEffect(SecretReference, {
  onExcessProperty: "error",
});

/** Validate a reference without resolving its value. */
export function secretReference(input: unknown) {
  /** Replace validation errors with an invalid-reference failure that omits rejected input. */
  function invalidReferenceFailure() {
    return new SecretFailure({
      reason: "invalid",
    });
  }

  // Decoder diagnostics can echo rejected plaintext supplied in place of a reference.
  return decode(input).pipe(Effect.mapError(invalidReferenceFailure));
}

/** Invoke a fixed trusted adapter or return a runtime-owned reference untouched. */
export class SecretProvider extends Context.Service<
  SecretProvider,
  {
    /** Callers request secret use and receive a reference or a failure, never plaintext. */
    readonly use: (input: unknown) => Effect.Effect<SecretReference, SecretFailure>;
  }
>()("tessera/SecretProvider") {}
