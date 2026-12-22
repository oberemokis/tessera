import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Effect, Redacted, Tracer, Result } from "effect";
import { SecretProvider, secretReference } from "./secrets.ts";
import { localSecrets, macKeychain } from "./local-secrets.ts";

const env = {
  owner: "harness",
  id: "build",
};

const key = {
  owner: "harness",
  id: "review",
};

const native = {
  owner: "runtime",
  id: "opencode",
};

const bindings = new Map([
  [
    "build",
    {
      source: "environment" as const,
      name: "BUILD_TOKEN",
    },
  ],
  [
    "review",
    {
      source: "keychain" as const,
      service: "tessera",
      account: "review",
    },
  ],
]);

/** Create a test provider with configurable secrets, permissions, failures, and usage records. */
function harness() {
  const values: Record<string, string> = {};

  const lookups: string[] = [];

  const used: Redacted.Redacted<string>[] = [];

  const markers = [randomUUID(), randomUUID()];

  const state = {
    allowed: true,
    fail: false,
    revoke: false,
  };

  const matches: number[] = [];

  const layer = localSecrets({
    bindings,
    environment: values,
    keychain: macKeychain(
      /** Record the command, optionally revoke access, then fail or return a newline-terminated password. */
      async function simulateKeychainLookup(file, args) {
        lookups.push([file, ...args].join(" "));

        if (state.revoke) {
          state.allowed = false;
        }

        if (state.fail) {
          throw new Error(markers.join());
        }

        return `${values.KEY ?? ""}\n`;
      },
    ),

    /** When enabled, authorize every alias except the one named other. */
    authorize: async (ref) => state.allowed && ref.id !== "other",

    /** Retain the handle, then record the matching marker index or throw with plaintext. */
    consume: async (_, value) => {
      used.push(value);

      if (state.fail) {
        throw new Error(Redacted.value(value));
      }

      // Only the adapter may see plaintext. Retain the match index, never the value.

      /** Determine whether the candidate marker exactly matches the consumed secret's plaintext. */
      function matchesConsumedSecret(marker: NonNullable<typeof markers>[number]) {
        return marker === Redacted.value(value);
      }

      /** Find the first marker corresponding to a consumed secret. */
      function consumedMarkerIndex() {
        return markers.findIndex(matchesConsumedSecret);
      }

      matches.push(consumedMarkerIndex());
    },
  });

  /** Run secret requests with the test harness's configured provider. */
  const use = (input: unknown) =>
    Effect.gen(
      /** Ask the active provider to use the input and return its reference. */
      function* requestSecretUse() {
        const provider = yield* SecretProvider;

        return yield* provider.use(input);
      },
    ).pipe(Effect.provide(layer));

  return {
    values,
    markers,
    lookups,
    used,
    matches,
    state,
    use,
  };
}

it.effect(
  "resolve each environment or keychain rotation at use time and release handles",
  /** Repeated requests retrieve rotated environment and keychain secrets and release every handle. */
  function refreshRotatedSecrets() {
    return Effect.gen(
      /** Run the same build and review requests before and after rotating both secrets. */
      function* reuseRequestsAcrossRotations() {
        const { values, markers, lookups, used, matches, use } = harness();

        const build = use(env);

        const review = use(key);

        for (const marker of markers) {
          values.BUILD_TOKEN = marker;

          values.KEY = marker;

          yield* build;

          yield* review;
        }

        expectCurrentSecretPairs(matches, [0, 0, 1, 1]);

        expectTwoReviewLookups(
          lookups,
          Array(2).fill("/usr/bin/security find-generic-password -s tessera -a review -w"),
        );

        for (const handle of used) {
          /** Try to read a rotated secret through its retained handle. */
          function readRotatedSecret() {
            return Redacted.value(handle);
          }

          expectRotatedHandlesWiped(Result.try(readRotatedSecret), "Failure");
        }
      },
    );
  },
);

/** Both sources deliver the first marker, then both deliver the second. */
function expectCurrentSecretPairs(observed: readonly number[], expected: readonly number[]) {
  expect(observed).toEqual(expected);
}

/** The provider requests the review account's generic password from service tessera exactly twice. */
function expectTwoReviewLookups(observed: readonly string[], expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Reading any retained handle from either rotation throws an error. */
function expectRotatedHandlesWiped(observed: Result.Result<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

it.effect(
  "leave runtime credentials native and refuse unregistered or denied lookups",
  /** The provider preserves runtime references and blocks lookups for unregistered or denied aliases. */
  function enforceLocalSecretAccess() {
    return Effect.gen(
      /** Request runtime and unregistered aliases, then disable access and try both local sources. */
      function* probeLocalAccessLimits() {
        const { state, lookups, use, used, values } = harness();

        expectUnchangedRuntimeReference(yield* use(native), native);

        expectSecretFailure(
          (yield* Effect.flip(
            use({
              owner: "harness",
              id: "unregistered",
            }),
          )).reason,
          "missing",
        );

        state.allowed = false;

        Object.defineProperty(values, "BUILD_TOKEN", {
          /** Throw on any attempt to read the build token. */
          get() {
            throw Error("unexpected lookup");
          },
        });

        for (const ref of [env, key]) {
          expectSecretFailure((yield* Effect.flip(use(ref))).reason, "denied");
        }

        expectNoLocalEffects(lookups, used, [], []);

        /** Denied access must precede secret lookup and delivery. */
        function expectNoLocalEffects(
          observedLookups: typeof lookups,
          observedUsed: typeof used,
          expectedLookups: readonly [],
          expectedDeliveries: readonly [],
        ) {
          expect(observedLookups).toEqual(expectedLookups);
          expect(observedUsed).toEqual(expectedDeliveries);
        }
      },
    );
  },
);

/** The provider returns the runtime reference with its original owner and alias. */
function expectUnchangedRuntimeReference(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Check why the secret cannot be supplied to the callback.
 * @param observed - Failure reason from the secret provider.
 * @param expected - Required reason.
 * @returns Nothing; a mismatch fails the test.
 */
function expectSecretFailure(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.effect(
  "revocation during a keychain lookup prevents delivery",
  /** Revoking access during a keychain lookup prevents secret delivery. */
  function blockRevokedKeychainDelivery() {
    return Effect.gen(
      /** Provide a keychain password, then revoke access during its lookup. */
      function* revokeDuringLookup() {
        const { state, values, markers, used, use } = harness();

        values.KEY = markers.join();

        state.revoke = true;

        expectSecretFailure((yield* Effect.flip(use(key))).reason, "denied");

        expectRevokedSecretWithheld(used, []);
      },
    );
  },
);

/** The consumer never receives the secret after access revocation. */
function expectRevokedSecretWithheld(observed: unknown, expected: readonly []) {
  expect(observed).toEqual(expected);
}

it.effect(
  "missing and empty values cannot reach the adapter",
  /** The provider withholds missing and empty secrets from the consumer. */
  function rejectMissingAndEmptySecrets() {
    return Effect.gen(
      /** Request an absent environment variable and an empty keychain password. */
      function* requestUnsetSecrets() {
        const { use, used } = harness();

        for (const ref of [env, key]) {
          expectSecretFailure((yield* Effect.flip(use(ref))).reason, "missing");
        }

        expectNoEmptyDeliveries(used, []);
      },
    );
  },
);

/** Neither the missing variable nor the empty password reaches the consumer. */
function expectNoEmptyDeliveries(observed: unknown, expected: readonly []) {
  expect(observed).toEqual(expected);
}

it.effect(
  "keep snapshots, diagnostic artifacts, prompts, errors and spans free of synthetic credentials",

  /** Snapshots, prompts, artifacts, errors, and trace spans expose no synthetic credentials. */
  function preventDiagnosticLeaks() {
    return Effect.gen(
      /** Trace successful and failing requests, then search diagnostics for both credential markers. */
      function* scanDiagnosticsForSecrets() {
        const { values, markers, use, used, state } = harness();

        const spans: Tracer.Span[] = [];

        const tracer = Tracer.make({
          /** Create a native trace span, record it for inspection, and return it. */
          span(options) {
            const span = Tracer.nativeTracer.span(options);

            spans.push(span);

            return span;
          },
        });

        const snapshot = yield* secretReference(env);

        const prompt = JSON.stringify({
          credential: snapshot,
        });

        values.BUILD_TOKEN = markers.join();

        const outcome = yield* use(env).pipe(Effect.withTracer(tracer));

        expectReferenceSnapshotOnly(outcome, snapshot);

        state.fail = true;

        const failures: Effect.Error<ReturnType<typeof use>>[] = [];

        for (const raw of [
          key,
          env,
          {
            ...env,
            value: markers.join(),
          },
        ]) {
          failures.push(yield* use(raw).pipe(Effect.flip, Effect.withTracer(tracer)));
        }

        /** Extract the reason code from each secret failure. */
        function failureReason(f: NonNullable<typeof failures>[number]) {
          return f.reason;
        }

        /** Report failure reasons without sensitive values. */
        function failureReasons() {
          return failures.map(failureReason);
        }

        expectDistinctFailureReasons(failureReasons(), ["unavailable", "consumer", "invalid"]);

        expectDiagnosticTraffic(spans, used, 0, 2);

        for (const handle of used) {
          /** Try to recover plaintext from a handle retained during tracing. */
          function readTracedSecret() {
            return Redacted.value(handle);
          }

          expectTracedHandlesWiped(Result.try(readTracedSecret), "Failure");
        }

        const artifact = JSON.stringify({
          snapshot,
          failures,
          used,
        });

        const diagnostics = inspect(
          {
            prompt,
            artifact,
            spans,
            failures,
          },
          {
            depth: null,
          },
        );

        for (const marker of markers) {
          expectNoCredentialMarkers(diagnostics.includes(marker), false);
        }

        /** The redaction check requires both exported spans and actual consumer traffic. */
        function expectDiagnosticTraffic(
          observedSpans: typeof spans,
          observedUsed: typeof used,
          expectedMinimumSpans: number,
          expectedCalls: number,
        ) {
          expect(observedSpans.length).toBeGreaterThan(expectedMinimumSpans);
          expect(observedUsed).toHaveLength(expectedCalls);
        }
      },
    );
  },
);

/** Successful use returns only the original reference data, without the secret. */
function expectReferenceSnapshotOnly(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Keychain errors yield unavailable, delivery errors yield consumer, and unexpected properties yield invalid. */
function expectDistinctFailureReasons(observed: unknown, expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Reading either handle throws after successful or failed delivery. */
function expectTracedHandlesWiped(observed: Result.Result<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

/** The inspected diagnostics contain neither synthetic credential marker. */
function expectNoCredentialMarkers(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}
