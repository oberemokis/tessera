import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Effect, Redacted, Tracer } from "effect";
import { SecretProvider, secretReference } from "./secrets.ts";
import { localSecrets, macKeychain } from "./local-secrets.ts";

const env = { owner: "harness", id: "build" };
const key = { owner: "harness", id: "review" };
const native = { owner: "runtime", id: "opencode" };

const bindings = new Map([
  ["build", { source: "environment" as const, name: "BUILD_TOKEN" }],
  ["review", { source: "keychain" as const, service: "tessera", account: "review" }],
]);

function harness() {
  const values: Record<string, string> = {};
  const lookups: string[] = [];
  const used: Redacted.Redacted<string>[] = [];
  const markers = [randomUUID(), randomUUID()];
  const state = { allowed: true, fail: false, revoke: false };
  const matches: number[] = [];

  const layer = localSecrets({
    bindings,
    environment: values,
    keychain: macKeychain(async (file, args) => {
      lookups.push([file, ...args].join(" "));
      if (state.revoke) state.allowed = false;
      if (state.fail) throw new Error(markers.join());

      return `${values.KEY ?? ""}\n`;
    }),
    authorize: async (ref) => state.allowed && ref.id !== "other",
    consume: async (_, value) => {
      used.push(value);
      if (state.fail) throw new Error(Redacted.value(value));

      // Only the adapter may see plaintext. Retain the match index, never the value.
      matches.push(markers.findIndex((marker) => marker === Redacted.value(value)));
    },
  });

  const use = (input: unknown) =>
    Effect.gen(function* () {
      const provider = yield* SecretProvider;

      return yield* provider.use(input);
    }).pipe(Effect.provide(layer));

  return { values, markers, lookups, used, matches, state, use };
}

it.effect("resolve each environment or keychain rotation at use time and release handles", () =>
  Effect.gen(function* () {
    const { values, markers, lookups, used, matches, use } = harness();
    const build = use(env);
    const review = use(key);

    for (const marker of markers) {
      values.BUILD_TOKEN = marker;
      values.KEY = marker;

      yield* build;
      yield* review;
    }

    expect(matches).toEqual([0, 0, 1, 1]);
    expect(lookups).toEqual(
      Array(2).fill("/usr/bin/security find-generic-password -s tessera -a review -w"),
    );

    for (const handle of used) expect(() => Redacted.value(handle)).toThrow();
  }),
);

it.effect("leave runtime credentials native and refuse unregistered or denied lookups", () =>
  Effect.gen(function* () {
    const { state, lookups, use, used, values } = harness();
    expect(yield* use(native)).toEqual(native);

    expect((yield* Effect.flip(use({ owner: "harness", id: "unregistered" }))).reason).toBe(
      "missing",
    );

    state.allowed = false;
    Object.defineProperty(values, "BUILD_TOKEN", {
      get() {
        throw Error("unexpected lookup");
      },
    });

    for (const ref of [env, key]) expect((yield* Effect.flip(use(ref))).reason).toBe("denied");

    expect(lookups).toEqual([]);
    expect(used).toEqual([]);
  }),
);

it.effect("revocation during a keychain lookup prevents delivery", () =>
  Effect.gen(function* () {
    const { state, values, markers, used, use } = harness();
    values.KEY = markers.join();
    state.revoke = true;

    expect((yield* Effect.flip(use(key))).reason).toBe("denied");
    expect(used).toEqual([]);
  }),
);

it.effect("missing and empty values cannot reach the adapter", () =>
  Effect.gen(function* () {
    const { use, used } = harness();

    for (const ref of [env, key]) expect((yield* Effect.flip(use(ref))).reason).toBe("missing");

    expect(used).toEqual([]);
  }),
);

it.effect(
  "keep snapshots, diagnostic artifacts, prompts, errors and spans free of synthetic credentials",
  () =>
    Effect.gen(function* () {
      const { values, markers, use, used, state } = harness();
      const spans: Tracer.Span[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options);

          spans.push(span);
          return span;
        },
      });

      const snapshot = yield* secretReference(env);
      const prompt = JSON.stringify({ credential: snapshot });
      values.BUILD_TOKEN = markers.join();
      const outcome = yield* use(env).pipe(Effect.withTracer(tracer));
      expect(outcome).toEqual(snapshot);

      state.fail = true;

      const failures = [];
      for (const raw of [key, env, { ...env, value: markers.join() }]) {
        failures.push(yield* use(raw).pipe(Effect.flip, Effect.withTracer(tracer)));
      }

      expect(failures.map((f) => f.reason)).toEqual(["unavailable", "consumer", "invalid"]);
      expect(spans.length).toBeGreaterThan(0);
      expect(used).toHaveLength(2);
      for (const handle of used) expect(() => Redacted.value(handle)).toThrow();

      const artifact = JSON.stringify({ snapshot, failures, used });
      const diagnostics = inspect({ prompt, artifact, spans, failures }, { depth: null });

      for (const marker of markers) expect(diagnostics.includes(marker)).toBe(false);
    }),
);
