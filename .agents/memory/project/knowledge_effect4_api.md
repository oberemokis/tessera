---
name: Effect 4 API names and packaging
description: Effect 3 names that no longer exist in effect 4.1.5, where the installed typings live, and the version constraints around Effect in this repository.
metadata:
  type: reference
  modified: 2026-12-13
---

## Confirmed fact

Current packaging (2026-12-13, registry peer metadata, `bun.lock` and
`scripts/check-stack.ts` verified by `bun run stack:check`):

- `@effect/opentelemetry` 4.2.1 requires OpenTelemetry SDK 3 and API
  >=1.10.0 <2. Use `@opentelemetry/sdk-trace` and
  `new SimpleSpanProcessor({ exporter })` with SDK 3.1.2.
- OpenCode SDK and plugin 2.5.1 still pin Effect 4.1.0; the harness uses 4.2.1.
  Earlier version-specific observations below are historical.

Checked against the installed `effect` 4.1.5 typings on 2026-11-25:

- Absent in v4: `Effect.catchAll` (use `Effect.catch`), `Effect.either` (use
  `Effect.result`), `Effect.forkDaemon` (use `Effect.forkDetach`),
  `Effect.Service` (use `Context.Service`), `Schema.TaggedErrorClass` (use
  `Schema.TaggedError` or `Data.TaggedError`), and `it.scoped` in
  `@effect/vitest` (`it.effect` already provides `Scope`).
- Present: `Effect.catch` (exported as `catch_ as catch`), `catchTag`,
  `catchTags`, `catchCause`, `catchDefect`, `ignore`, `ignoreCause`, `result`,
  `forkChild`, `forkScoped`, `forkIn`, `forkDetach`, `callback`, `promise`,
  `tryPromise`, `timeout`, `timeoutOption`, `timeoutOrElse`, `fn`,
  `fromNullishOr`, `partition`, `validate`, `acquireRelease`,
  `acquireUseRelease`, `addFinalizer`, `ensuring`, `onExit`, `flip`, `exit`;
  `Schema.decodeUnknownEffect`, `decodeUnknownSync`, `fromJsonString`,
  `Defect`, `brand`, `Class`, `TaggedClass`, `TaggedError`; `Context.Service`;
  `Layer.succeed`, `mock`, `effect`, `effectDiscard`, `launch`, `provide`,
  `provideMerge`; `Match.exhaustive`, `tagsExhaustive`; `Clock.currentTimeMillis`;
  `DateTime.now`; `Config.String`, `Port`, `Redacted`, `schema`;
  `Redacted.value`; `FiberSet.make`; `ManagedRuntime.make`; `Stream.callback`;
  `Random.next`, `nextInt`; `Array.sort`; `TestClock.adjust`, `setTime`.
- `@effect/vitest` 4.1.5: `it.effect` (provides `Scope` and `TestClock`),
  `it.live`, `it.layer`, `it.effect.each`, `it.effect.prop`; `assertSuccess`,
  `assertFailure`, `assertExitFailure` in `@effect/vitest/utils`. It requires
  `vitest` `>=5.0.0 <6.0.0` and `effect` `^4.1.5`.
- Bun does not hoist `effect`: the typings are at
  `node_modules/.bun/effect@4.1.5/node_modules/effect/dist/<Module>.d.ts`, and
  Effect's own examples at `.../effect/ai-docs/`.
- `@opencode/plugin` 2.4.1 pins `effect` 4.1.0 exactly, so the plugin package
  holds two copies of Effect next to ours (4.1.5).

Rechecked with the server-stack dependencies on 2026-12-02:

- `@effect/platform-node`, `@effect/sql-pg` and `@effect/opentelemetry` 4.1.5
  accept Effect 4.1.5; their 4.2.0 releases require Effect 4.2.0.
- Shared SQL APIs are included under `effect/sql`; the PostgreSQL adapter is
  `@effect/sql-pg`. Do not add the separate Effect 3 `@effect/sql` package.
- Import the telemetry Node layer from `@effect/opentelemetry/NodeSdk`;
  the package root does not export a `NodeSdk` namespace.
- OpenTelemetry SDK 2.12.1 and logs 0.223.2 require API below 1.10.0.
  The root API dependency is therefore pinned to 1.9.0.
- OpenCode SDK 2.4.1 also depends on Effect 4.1.0; the existing Effect-version
  boundary still applies after installing the SDK.

## Why

Models remember Effect 3. A review rule or an implementation that uses an
Effect 3 name fails type checking at best and produces a false review finding
at worst. Two Effect copies break `instanceof`-style checks and tag identity
when Effect values cross between them.

## How to apply

Before using or recommending an Effect API, grep its name in the installed
`dist/<Module>.d.ts`. Do not pass Effect values (effects, layers, schemas,
errors) through `@opencode/plugin` APIs that come from its own Effect 4.1.0
without checking that the boundary works. Recheck this note when `effect` or
`@opencode/plugin` versions change.

Sources: `node_modules/.bun/effect@4.1.5/node_modules/effect/dist/*.d.ts`,
`node_modules/@effect/vitest/dist/index.d.ts` and `utils.d.ts`,
`npm view @effect/vitest@4.1.5 peerDependencies`, `npm view @opencode/plugin@2.4.1 dependencies`;
2026-11-25.

Server-stack sources: installed dependency manifests and
`node_modules/@effect/opentelemetry/dist/index.d.ts`, registry peer metadata
for adapter versions 4.1.5 and 4.2.0; 2026-12-02.
