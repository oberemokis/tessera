import { Context, Data, Effect, Schema } from "effect";

const id = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/u));
const Reference = Schema.Struct({ owner: Schema.Literals(["harness", "runtime"]), id });

/** Only provider aliases belong in durable settings. */
export type SecretReference = typeof Reference.Type;

/** Stable codes never carry rejected input, subprocess output or downstream causes. */
export class SecretFailure extends Data.TaggedError("SecretFailure")<{
  readonly reason: "invalid" | "missing" | "denied" | "unavailable" | "consumer";
}> {}

const decode = Schema.decodeUnknownEffect(Reference, { onExcessProperty: "error" });

/** Validate a reference without resolving its value. */
export function secretReference(input: unknown) {
  return decode(input).pipe(Effect.mapError(() => new SecretFailure({ reason: "invalid" })));
}

/** Invoke a fixed trusted adapter or return a runtime-owned reference untouched. */
export class SecretProvider extends Context.Service<
  SecretProvider,
  {
    readonly use: (input: unknown) => Effect.Effect<SecretReference, SecretFailure>;
  }
>()("tessera/SecretProvider") {}
