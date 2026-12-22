import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Layer, Redacted } from "effect";
import { SecretFailure, SecretProvider, secretReference, type SecretReference } from "./secrets.ts";
import { hasNodeCode } from "../node-error.ts";

/** Callers identify a keychain password by service and account. */
type KeychainEntry = {
  /** Callers select the keychain as the secret source. */
  readonly source: "keychain";

  /** Callers specify the service associated with the keychain password. */
  readonly service: string;

  /** Callers specify the account associated with the service's password. */
  readonly account: string;
};

/** Callers bind a secret alias to a keychain entry or environment variable. */
type Binding =
  /** A keychain binding selects a password by service and account. */
  | KeychainEntry
  /** An environment binding selects a secret by variable name. */
  | {
      /** Callers select the environment as the secret source. */
      readonly source: "environment";
      /** Callers name the environment variable that supplies the secret. */
      readonly name: string;
    };

/** Callers supply alias bindings, environment values, keychain access, authorization, and a trusted consumer. */
type Boundary = {
  /** Callers provide a read-only mapping from secret aliases to local sources. */
  readonly bindings: ReadonlyMap<string, Binding>;

  /** Callers supply environment variable names and their optional string values. */
  readonly environment: Readonly<
    Record<
      string,
      /** A string supplies the variable's value, which may be empty. */
      | string
      /** An undefined entry indicates that the variable has no value. */
      | undefined
    >
  >;

  /** Callers provide a keychain lookup accepting an entry and a cancellation signal. */
  readonly keychain: (
    entry: KeychainEntry,
    signal: AbortSignal,
  ) => Promise<
    /** A string carries the password returned by the keychain. */
    | string
    /** An undefined response indicates that the keychain supplied no password. */
    | undefined
  >;

  /** Callers supply a function that decides whether to authorize a secret reference. */
  readonly authorize: (reference: SecretReference) => Promise<boolean>;

  /** The trusted consumer receives a reference, a redacted secret, and a cancellation signal. */
  readonly consume: (
    reference: SecretReference,
    value: Redacted.Redacted<string>,
    signal: AbortSignal,
  ) => Promise<void>;
};

const execute = promisify(execFile);

/** Capture standard output using an empty environment, 10-second timeout, and 65,536-byte buffer limit. */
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
  return (
    /** Read the generic password, stripping only one trailing newline and rethrowing unexpected errors. */
    async function readKeychainPassword({ service, account }, signal) {
      try {
        const output = await run(
          "/usr/bin/security",
          ["find-generic-password", "-s", service, "-a", account, "-w"],
          signal,
        );

        // Strip the CLI terminator only; whitespace can belong to the password.
        return output.replace(/\n$/u, "");
      } catch (error) {
        if (hasNodeCode(error, 44)) {
          return undefined;
        }

        throw error;
      }
    }
  );
}

/** Deny access if authorization fails or returns anything other than true. */
const check = Effect.fn(function* (boundary: Boundary, reference: SecretReference) {
  /** Request authorization for the supplied secret reference. */
  function authorizeReference() {
    return boundary.authorize(reference);
  }

  /** Convert authorization errors into access denials without exposing their causes. */
  function authorizationDenied() {
    return new SecretFailure({
      reason: "denied",
    });
  }

  const allowed = yield* Effect.tryPromise({
    try: authorizeReference,
    catch: authorizationDenied,
  });

  if (allowed !== true) {
    return yield* new SecretFailure({
      reason: "denied",
    });
  }
});

/** Read the bound keychain entry or environment variable, ignoring inherited properties. */
async function read(boundary: Boundary, binding: Binding, signal: AbortSignal) {
  if (binding.source === "keychain") {
    return boundary.keychain(binding, signal);
  }

  const { environment } = boundary;

  return Object.hasOwn(environment, binding.name) ? environment[binding.name] : undefined;
}

/** Read the authorized binding without disclosing failures from the secret provider. */
function readSecretValue(boundary: Boundary, binding: Binding) {
  /** Read the bound secret with the supplied cancellation signal. */
  function readBoundSecret(signal: AbortSignal) {
    return read(boundary, binding, signal);
  }

  /** Report secret read errors as unavailable without exposing their underlying causes. */
  function secretUnavailable() {
    return new SecretFailure({
      reason: "unavailable",
    });
  }

  return Effect.tryPromise({
    try: readBoundSecret,
    catch: secretUnavailable,
  });
}

/** Authorize access, reject missing bindings and absent or empty values, then redact the secret. */
const acquire = Effect.fn(function* (boundary: Boundary, reference: SecretReference) {
  yield* check(boundary, reference);

  const binding = boundary.bindings.get(reference.id);
  if (!binding) {
    return yield* new SecretFailure({
      reason: "missing",
    });
  }

  const value = yield* readSecretValue(boundary, binding);
  if (!value) {
    return yield* new SecretFailure({
      reason: "missing",
    });
  }

  return Redacted.make(value);
});

/** Reauthorize the reference before delivering the redacted secret to the trusted consumer. */
const deliver = Effect.fn(function* (
  boundary: Boundary,
  reference: SecretReference,
  value: Redacted.Redacted<string>,
) {
  // A keychain prompt can outlive the caller's grant.
  yield* check(boundary, reference);

  /** Pass the reference, redacted secret, and cancellation signal to the trusted consumer. */
  function consumeSecret(signal: AbortSignal) {
    return boundary.consume(reference, value, signal);
  }

  /** Convert delivery errors into consumer failures without exposing their causes. */
  function consumerFailure() {
    return new SecretFailure({
      reason: "consumer",
    });
  }

  yield* Effect.tryPromise({
    try: consumeSecret,
    catch: consumerFailure,
  });
});

/** Bind one authenticated operation to its trusted alias registry and consumer. */
export function localSecrets(boundary: Boundary) {
  /** Return a validated, frozen reference; deliver and wipe only harness-owned secrets. */
  const use = Effect.fn("SecretProvider.use")(function* (input: unknown) {
    const reference = Object.freeze(yield* secretReference(input));
    if (reference.owner === "runtime") {
      return reference;
    }

    yield* Effect.acquireUseRelease(
      Effect.interruptible(acquire(boundary, reference)),

      /** Reauthorize the reference before passing the acquired secret to the consumer. */
      function deliverAcquiredSecret(value) {
        return deliver(boundary, reference, value);
      },

      /** Prepare to wipe the acquired secret when delivery finishes or fails. */
      function prepareSecretCleanup(value) {
        return Effect.sync(
          /** Invalidate the redacted handle so subsequent plaintext reads throw. */
          function wipeSecretHandle() {
            return Redacted.wipeUnsafe(value);
          },
        );
      },
    );

    return reference;
  });

  return Layer.succeed(SecretProvider, {
    use,
  });
}
