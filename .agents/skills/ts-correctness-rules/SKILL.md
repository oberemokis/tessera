---
name: ts-correctness-rules
description: >-
  Correctness review rules for TypeScript and Effect 4 code: effects that never
  run, fibers and concurrency, the error channel and silent failures, defects,
  nullish and index handling, JavaScript traps, resources, scopes, timeouts and
  interruption, boundary decoding, batches and edge cases.
---

# Correctness rules (TypeScript / Effect 4)

Each rule: what to look for, why it is a bug, what correct looks like, when not
to flag. Severities are defaults; adjust with evidence per the
[review protocol](../ts-review-protocol/SKILL.md). API names refer to the
installed harness `effect`; verify names in `node_modules/effect/dist/*.d.ts` first.

## A. Effects, fibers and concurrency

**A1. Is the effect run?** An `Effect` value built inside `Effect.gen` without
`yield*`, or returned nowhere, does nothing: the write, send or log never
happens and nothing fails. Also a forked fiber that nothing owns:
`Effect.forkDetach` without a stated reason, or a fork whose failure nobody
observes. Correct: `yield*` it, return it, or fork it into an owner
(`Effect.forkChild`, `Effect.forkScoped`, `Effect.forkIn`, a `FiberSet` tied to a
layer's scope). **critical** when the lost effect writes, sends or acknowledges;
**high** otherwise.

**A2. Promises inside effects.** An `async` callback or a bare promise inside
`Effect.gen`, `Effect.sync` or a service method: the rejection bypasses the
error channel and interruption cannot stop it. `array.forEach(async ...)`
anywhere. Correct: `Effect.tryPromise` (or `Effect.promise` only for work that
cannot fail), `Effect.forEach` with an explicit `{ concurrency }`. **critical**
on error paths, **high** otherwise.

**A3. Is the failure strategy of a batch explicit?** `Effect.all` and
`Effect.forEach` fail fast and interrupt the siblings; partial side effects
already done stay done. Correct: all-or-nothing only when the effects are
idempotent; otherwise `Effect.all(..., { mode: "result" })`, `Effect.partition`
or `Effect.validate`, and report both successes and failures. Unbounded
concurrency over external input (no `concurrency` option on a large or external
collection) is a finding. `Effect.race` interrupts the loser: flag a loser that
holds a resource without a finalizer. **high**.

**A4. Running effects outside the entry point.** `Effect.runPromise`,
`Effect.runSync` or `Effect.runFork` inside a library, service, layer or
handler: it escapes the caller's context, scope, interruption and error
channel. Allowed only at the program entry point or behind one
`ManagedRuntime.make` at a host boundary (for example the OpenCode plugin's
callbacks). **high**; **critical** when it loses a failure of a write.

**A5. Callback APIs.** Wrapping a callback or event API by hand so that it can
resume twice or never, or without routing the `error` event into the failure
channel. Correct: `Effect.callback` with a single resume and a cleanup, or
`Stream.callback` for event streams. **high**.

**A6. Timeouts and cancellation.** An external call (OpenCode HTTP, socket,
child process, git) without a deadline can hang a fiber forever. Correct:
`Effect.timeout`, `Effect.timeoutOption` or `Effect.timeoutOrElse` once at the
adapter. `Effect.tryPromise` and `Effect.promise` pass an `AbortSignal` to
their thunk that fires on interruption; flag a `fetch` or child process that
ignores it. **high**; **critical** on a path the user waits on with no upstream
timeout.

## B. The error channel and silent failures

**B1. Expected failures are typed.** An expected failure (not found, rejected
input, service unavailable) must be a tagged error in `E`, created with
`Data.TaggedError` or `Schema.TaggedError`. Failing with a string, a plain
object or a generic `Error` loses the tag that callers match on. A `throw`
inside `Effect.sync` or `Effect.gen` becomes a defect, not a failure.
**high**.

**B2. Is the handler narrow?** `Effect.catchTag` and `Effect.catchTags` handle
named failures; `Effect.catch` handles every failure in `E`; `Effect.catchCause`
also sees defects and interruption. A handler wider than the failures it means
to handle swallows the rest. **high**; **critical** when it hides a failed write.

**B3. Silent-failure patterns**, all **critical** unless the code proves the
fallback is intended and safe:
- `Effect.ignore` without `{ log: ... }` on work whose failure matters;
- `Effect.orElseSucceed` or a `catch` returning an empty value or default that
  callers then treat as real data;
- `Effect.catchCause` or `Effect.ignoreCause` that also swallows interruption,
  so the fiber cannot be stopped;
- `Effect.orDie` on an expected, recoverable failure, which turns it into a
  defect the caller cannot handle;
- `Effect.promise` around work that can fail: the rejection becomes a defect;
- a retry (`Effect.retry` with a `Schedule`) that exhausts and then falls back
  to success.
An acceptable fallback needs all three: the caller is told (a logged failure
with context, or a returned value the caller checks), the value is safe for
every downstream use, and a comment states why. Missing one is **high**.

**B4. Causes are kept.** Mapping a failure to a new error with
`Effect.mapError` without keeping the original: add a `cause` field
(`Schema.Defect()` in a schema-defined error) or keep the original tag.
A failure message without the operation, identifier or value is **medium**.

**B5. Defects and the entry point.** Only the program entry point decides what
an unexpected defect does to the process; nothing else installs
`process.on("unhandledRejection" | "uncaughtException")` handlers. The entry
point itself is chosen with the runtime platform (not decided yet). **critical**
for a handler that logs and continues.

## C. Nullish, Option and indexing

- **C1. Index access without a check** (`arr[i].x`, `record[key].y`); the
  compiler types it `T | undefined` under `noUncheckedIndexedAccess`, so check
  the narrowing. **high**; **critical** if the value feeds persistence or an
  external call.
- **C2. Optional chaining that hides a required value.** `task?.id` where the
  task must exist turns a bug into a silent `undefined`. Prefer `Option` or
  `Effect.fromNullishOr` with a typed failure where absence is meaningful.
  **high**.
- **C3. `||` where `??` is meant** on legitimately falsy input (`0`, `""`).
  **high**.
- **C4. Truthiness on `0`, `""` or `NaN`.** **high**.
- **C5. Non-null assertions (`!`) in a body** that silence a real absence. **high**.
- **C6. `in`, `hasOwnProperty`, `Object.keys` and `for...in` semantics.** **medium**.
- **C7. Exhaustiveness.** A `switch` or `if` chain on a tag without
  `Match.exhaustive`, `Match.tagsExhaustive` or a `never` default: a new variant
  falls through. **high**.
- **C8. External data used as a typed value.** `JSON.parse(text) as T` or a cast
  on an HTTP or RPC body. Correct: `Schema.decodeUnknownEffect` (or
  `Schema.fromJsonString`) at the boundary, failing with a typed error.
  `Schema.decodeUnknownSync` inside effectful code throws a defect; flag it.
  **high** on external input.

## D. JavaScript traps

- **D1.** `==` and `!=` except `== null`. **medium**.
- **D2.** `NaN` comparisons, `Number("")` is `0`, `parseInt` without a radix,
  `Math.max()` of an empty array. **high** where used arithmetically.
- **D3.** Default `sort()` is lexicographic and mutates; use `toSorted` with a
  comparator or `Array.sort` with an `Order` from Effect. **critical** if the
  order drives a decision.
- **D5.** Closures over a mutated loop variable. **high**.
- **D6.** `this` lost when a method is passed as a callback. **high**.
- **D7.** Module-level mutable state shared across tasks or sessions; use a
  `Ref` inside a service. **high**; **critical** if one task's data can reach
  another.
- **D8.** Shallow copy assumed deep. **high** when the original is reused.
- **D9.** Mutating an array while iterating it. **critical**.
- **D10.** String length counts UTF-16 code units; partial multi-byte chunks
  decoded as text corrupt it. **high** at I/O boundaries.
- **D11.** `Date.now()`, `new Date()` or `Math.random()` in logic that needs
  determinism or tests. Use `Clock.currentTimeMillis`, `DateTime.now` and
  `Random`, which `TestClock` controls. **high**.
- **D12.** Object keys are strings; `Map` and `Set` compare objects by
  reference. **medium**.

## E. Edge cases to run against every changed function

| Input class | Cases |
| --- | --- |
| collections | empty; one element; duplicates; very large |
| strings | `""`; whitespace-only; unicode; very long; multi-line task text |
| numbers | `0`; negative; `NaN`; `Infinity`; float vs integer |
| nullish | `null` vs `undefined`; missing vs present-but-null JSON field |
| objects | extra keys; missing keys; class instance vs plain object |
| time | `TestClock` at boundaries; clock jumps; long idle; restart in the middle |
| I/O | timeout vs refused vs reset; empty body; non-JSON 200; 404 on a deleted session; OpenCode down |
| concurrency | the same command twice; retry after partial success; interruption mid-write; a result arriving after the caller gave up |
| state | called before init; called twice; called after close; runtime restarted between two steps |

**critical** if reachable from external input with wrong data or a crash;
**high** if reachable from internal callers; **medium** if only theoretical.

## F. Resources and process

- **F1. Synchronous I/O or CPU-heavy work** on a path that serves requests or
  polls sessions blocks every fiber. **critical** in the runtime; acceptable at
  startup or in a CLI command.
- **F2. Resources released on every path.** Sockets, child processes, file
  handles, SQLite connections, intervals, listeners and worktrees acquired
  without `Effect.acquireRelease`, `Effect.acquireUseRelease`,
  `Effect.addFinalizer`, `Effect.ensuring` or a scoped `Layer.effect`.
  **high**; **critical** for long-lived handles in the runtime.
- **F3. `process.exit()`** anywhere but the entry point. **high**.
- **F4. Backpressure** ignored when writing to a stream or socket in a loop. **high**.
- **F5. Shutdown.** Fibers, sockets and child processes that outlive the
  runtime's scope; a layer launched without releasing its resources on
  interruption. **medium**; **high** for the runtime process.
- **F6. Configuration** read from `process.env` inside logic instead of once
  through `Config` (`Config.String`, `Config.Port`, `Config.Redacted`).
  **high**.

## G. Boundaries and batches

- **G1. Decode at the boundary, trust inside.** RPC input, OpenCode responses,
  workflow files, environment and CLI arguments are decoded with a schema at
  the entry point and fail with a typed error naming the field. **high**.
- **G2. Partial batch failure** without a record of which items succeeded. **high**.
- **G3. Non-idempotent retry** of an operation that already had a side effect
  (a prompt sent, a commit made, a message posted). **critical**.
- **G4. HTTP status not checked.** A 4xx or 5xx body decoded as data. **high**.

## H. Types as correctness (bodies only; exported signatures belong to contract)

- **H1.** `T | undefined` used as `T` via a cast, `!` or a missing check. **high**.
- **H2.** `@ts-ignore`, `@ts-expect-error`, `as any` or `as unknown as X` added to
  silence the checker. **medium**; **high** if it hides a real case.
- **H3.** Narrowing on the wrong branch or a union handled partially. **high**.
- **H4.** `any` or an unchecked `unknown` reaching a decision. **high**.

## I. Checks for this zone

Use the coordinator's `bun run check` output. oxlint here has no type-aware
promise or Effect rules; inspect by reading rather than inventing a green
result. A focused isolated probe may confirm a specific Effect behavior.

## J. Output addendum: "Edge cases found"

After Findings, list every edge case you identified, including handled ones:

```
- `packages/x/src/file.ts::name` — <case> — handled | unhandled (finding above)
```

The test reviewer receives this list; keep it complete and terse.
