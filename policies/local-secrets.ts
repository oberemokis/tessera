import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Layer, Redacted } from "effect";
import { SecretFailure, SecretProvider, secretReference, type SecretReference } from "./secrets.ts";

type KeychainEntry = {
  readonly source: "keychain";
  readonly service: string;
  readonly account: string;
};
type Binding = KeychainEntry | { readonly source: "environment"; readonly name: string };

type Boundary = {
  readonly bindings: ReadonlyMap<string, Binding>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly keychain: (entry: KeychainEntry, signal: AbortSignal) => Promise<string | undefined>;
  readonly authorize: (reference: SecretReference) => Promise<boolean>;
  readonly consume: (
    reference: SecretReference,
    value: Redacted.Redacted<string>,
    signal: AbortSignal,
  ) => Promise<void>;
};

const execute = promisify(execFile);

async function runSecurity(file: string, args: string[], signal: AbortSignal) {
  const { stdout } = await execute(file, args, {
    signal,
    timeout: 10000,
    env: {},
    maxBuffer: 65536,
  });

  return stdout;
}

/** Read a macOS generic password without a shell or inherited environment. */
export function macKeychain(run = runSecurity): Boundary["keychain"] {
  return async ({ service, account }, signal) => {
    try {
      const output = await run(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", account, "-w"],
        signal,
      );

      // Strip the CLI terminator only; whitespace can belong to the password.
      return output.replace(/\n$/u, "");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 44) return undefined;

      throw error;
    }
  };
}

const check = Effect.fn(function* (boundary: Boundary, reference: SecretReference) {
  const allowed = yield* Effect.tryPromise({
    try: () => boundary.authorize(reference),
    catch: () => new SecretFailure({ reason: "denied" }),
  });

  if (allowed !== true) return yield* new SecretFailure({ reason: "denied" });
});

async function read(boundary: Boundary, binding: Binding, signal: AbortSignal) {
  if (binding.source === "keychain") return boundary.keychain(binding, signal);

  const { environment } = boundary;
  return Object.hasOwn(environment, binding.name) ? environment[binding.name] : undefined;
}

const acquire = Effect.fn(function* (boundary: Boundary, reference: SecretReference) {
  yield* check(boundary, reference);

  const binding = boundary.bindings.get(reference.id);
  if (!binding) return yield* new SecretFailure({ reason: "missing" });

  const value = yield* Effect.tryPromise({
    try: (signal) => read(boundary, binding, signal),
    catch: () => new SecretFailure({ reason: "unavailable" }),
  });

  if (!value) return yield* new SecretFailure({ reason: "missing" });

  return Redacted.make(value);
});

const deliver = Effect.fn(function* (
  boundary: Boundary,
  reference: SecretReference,
  value: Redacted.Redacted<string>,
) {
  // A keychain prompt can outlive the caller's grant.
  yield* check(boundary, reference);

  yield* Effect.tryPromise({
    try: (signal) => boundary.consume(reference, value, signal),
    catch: () => new SecretFailure({ reason: "consumer" }),
  });
});

/** Bind one authenticated operation to its trusted alias registry and consumer. */
export function localSecrets(boundary: Boundary) {
  const use = Effect.fn("SecretProvider.use")(function* (input: unknown) {
    const reference = Object.freeze(yield* secretReference(input));
    if (reference.owner === "runtime") return reference;

    yield* Effect.acquireUseRelease(
      Effect.interruptible(acquire(boundary, reference)),
      (value) => deliver(boundary, reference, value),
      (value) => Effect.sync(() => Redacted.wipeUnsafe(value)),
    );

    return reference;
  });

  return Layer.succeed(SecretProvider, { use });
}
