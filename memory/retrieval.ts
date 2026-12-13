import { Clock, Effect, Schema as S } from "effect";
import { literal, material, source } from "./source.ts";

/** Trusted identity for one workspace lease and one authorized recipient. */
export type ContextScope = Readonly<{
  actorId: string;
  projectId: string;
  execution: string;
  snapshot: string;
  root: string;
  stage: string;
  role: string;
}>;
type Reference = { readonly ownerId: string; readonly digest: string };
type Repository = { path: string } & (
  | { kind: "file" }
  | { kind: "literal"; query: string }
  | { kind: "callers"; symbol: string }
);
/** IDs are safe diagnostic handles assigned by the harness. */
export type Need = Readonly<
  { id: string; required: boolean } & (Repository | { kind: "artifact"; ref: Reference })
>;
type Route = "provider" | "file" | "ripgrep" | "artifact";
type Gap = "Unavailable" | "Denied" | "Stale" | "Coverage";

/** Bind artifact reads to the authenticated store; policy must cover source verification too. */
export type Access<R = never> = {
  allow: (scope: ContextScope, need: Need, route: Route) => Effect.Effect<boolean, unknown, R>;
  readArtifact: (scope: ContextScope, ref: Reference) => Effect.Effect<Uint8Array, unknown, R>;
};

const Answer = S.Union([
  S.Struct({ unavailable: S.Literal(true) }),
  S.Struct({ denied: S.Literal(true) }),
  S.Struct({ text: S.String }),
  S.Struct({
    complete: S.Literal(true),
    snapshot: S.String,
    root: S.String,
    path: S.String,
    symbol: S.String,
    digest: S.String,
    lines: S.Array(S.Int),
  }),
]);
const decode = S.decodeUnknownEffect(Answer, { onExcessProperty: "error" });

/** Only explicit unavailability permits fallback. Unknown transport failures fail closed. */
export type Provider = {
  name: string;
  fetch: (scope: ContextScope, request: Repository, signal: AbortSignal) => Promise<unknown>;
};

type Lean = {
  ctx_read: (
    request: { path: string; raw: true; fresh: true },
    signal: AbortSignal,
  ) => Promise<unknown>;
  ctx_callgraph?: (
    request: { action: "callers"; file: string; symbol: string },
    signal: AbortSignal,
  ) => Promise<unknown>;
};

/** Bind an already scoped lean-ctx session. Caller coverage requires a structured attestation. */
export function leanContext(client: Lean): Provider {
  return {
    name: "lean-ctx",
    async fetch(scope, need, signal) {
      const path = scope.root + "/" + need.path;
      if (need.kind === "callers") {
        if (!client.ctx_callgraph) return { unavailable: true };

        return client.ctx_callgraph({ action: "callers", file: path, symbol: need.symbol }, signal);
      }

      const result = await client.ctx_read({ path, raw: true, fresh: true }, signal);

      return typeof result === "string" ? { text: result } : result;
    },
  };
}

function authorize<R>(access: Access<R>, scope: ContextScope, need: Need, route: Route) {
  return access.allow(scope, need, route).pipe(
    Effect.mapError(() => "Denied" as const),
    Effect.flatMap((ok) => (ok === true ? Effect.void : Effect.fail("Denied" as const))),
  );
}

function artifact<R>(access: Access<R>, scope: ContextScope, ref: Reference) {
  return Effect.gen(function* () {
    const bytes = yield* access
      .readArtifact(scope, ref)
      .pipe(Effect.mapError(() => "Unavailable" as const));
    const result = yield* Effect.try({
      try: () => material(bytes),
      catch: () => "Unavailable" as const,
    });
    if (result.digest !== ref.digest) return yield* Effect.fail("Stale" as const);

    return { ...result, origin: "artifact", ref };
  });
}

function answer(provider: Provider, scope: ContextScope, need: Repository) {
  return Effect.tryPromise((signal) => provider.fetch(scope, need, signal)).pipe(
    Effect.flatMap((value) => decode(value)),
    Effect.mapError(() => "Coverage" as const),
  );
}

function callerLines(
  scope: ContextScope,
  need: Repository,
  local: ReturnType<typeof material>,
  reply: typeof Answer.Type,
) {
  if (need.kind !== "callers" || !("complete" in reply)) return Effect.fail("Coverage" as const);
  if (
    reply.root !== scope.root ||
    reply.snapshot !== scope.snapshot ||
    reply.path !== need.path ||
    reply.symbol !== need.symbol ||
    reply.digest !== local.digest
  )
    return Effect.fail("Stale" as const);

  const lines = local.text.split("\n");
  const output: string[] = [];
  for (const n of reply.lines) {
    const line = lines[n - 1];
    if (line === undefined || !line.includes(need.symbol)) return Effect.fail("Coverage" as const);

    output.push(`${n}:${line}`);
  }

  return Effect.succeed(output.join("\n"));
}

function repository<R>(
  scope: ContextScope,
  need: Need & Repository,
  access: Access<R>,
  provider?: Provider,
) {
  return Effect.gen(function* () {
    if (!provider && need.kind === "callers") return yield* Effect.fail("Coverage" as const);
    const fallback = need.kind === "literal" ? "ripgrep" : "file";
    yield* authorize(access, scope, need, provider ? "provider" : fallback);
    const local = yield* source(scope.root, need.path);
    const reply = provider ? yield* answer(provider, scope, need) : undefined;

    if (reply && "denied" in reply) return yield* Effect.fail("Denied" as const);
    if (provider) {
      yield* authorize(access, scope, need, "provider");
      const current = yield* source(scope.root, need.path);
      if (current.digest !== local.digest) return yield* Effect.fail("Stale" as const);
    }

    const available = reply && !("unavailable" in reply);
    const origin = available && provider ? provider.name : fallback;

    if (need.kind === "callers") {
      if (!reply) return yield* Effect.fail("Coverage" as const);
      const text = yield* callerLines(scope, need, local, reply);

      return { origin, text, digest: local.digest, path: need.path };
    }

    if (available && (!("text" in reply) || reply.text !== local.text))
      return yield* Effect.fail("Stale" as const);
    if (provider && !available) yield* authorize(access, scope, need, fallback);

    if (need.kind === "file") return { ...local, path: need.path, origin };

    if (available) yield* authorize(access, scope, need, "ripgrep");
    const text = yield* literal(local.text, need.query);

    return { origin: "ripgrep", text, digest: local.digest, path: need.path };
  });
}

function resolve<R>(scope: ContextScope, need: Need, access: Access<R>, provider?: Provider) {
  return Effect.gen(function* () {
    if (need.kind !== "artifact") return yield* repository(scope, need, access, provider);

    yield* authorize(access, scope, need, "artifact");

    const item = yield* artifact(access, scope, need.ref);
    yield* authorize(access, scope, need, "artifact");

    return item;
  });
}

/** Build a fresh stage packet without provider history or raw failure details. */
export function retrieve<R>(
  scope: ContextScope,
  needs: readonly Need[],
  access: Access<R>,
  provider?: Provider,
) {
  return Effect.gen(function* () {
    const items = [];
    const gaps: { id: string; required: boolean; reason: Gap }[] = [];

    for (const need of needs) {
      const { id, required } = need;
      const result = yield* Effect.result(resolve(scope, need, access, provider));

      if (result._tag === "Failure") {
        gaps.push({ id, required, reason: result.failure });
        continue;
      }

      const retrievedAt = yield* Clock.currentTimeMillis;
      items.push({ ...result.success, id, required, retrievedAt, scope });
    }

    return { items, gaps, ready: !gaps.some((gap) => gap.required) };
  });
}
