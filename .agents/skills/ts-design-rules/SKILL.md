---
name: ts-design-rules
description: >-
  Design review rules for TypeScript and Effect 4 code: responsibility and size,
  extensibility, package boundaries and dependency direction, services and
  layers, side effects at import or layer construction, duplication and dead
  code, performance patterns and maintainability idioms.
---

# Design rules (TypeScript / Effect 4)

You judge whether the change will be easy to extend and hard to break. Not
whether it is correct today (correctness), not whether its contract is stated
(contract). Every finding names the concrete future cost. Read the
[review protocol](../ts-review-protocol/SKILL.md) with these rules. Size and
complexity numbers are signals, not gates.

## A. Responsibility and size

- **A1. Function or `Effect.gen` body over about 50 lines**, or one that does
  more than one thing. Extract by responsibility. **medium**; **high** if it
  mixes I/O with decisions (C2).
- **A2. File over about 250 lines** or a module whose name no longer describes
  it (`utils.ts`, `helpers.ts`, `index.ts` with logic) growing in this diff.
  **medium**.
- **A3. Nesting deeper than four levels.** Early return, extracted steps.
  **medium**.
- **A4. Complexity** of a changed function clearly high (many branches on
  business values). **medium**; **high** when extreme.
- **A5. More than two positional parameters**, or a boolean flag that selects
  behavior (two functions in one). **medium**.
- **A6. A service or module that gains an unrelated responsibility** in this
  diff (a session adapter that also decides task transitions). **high**.

Do not flag size in tests, schema definitions or declarative tables.

## B. Extensibility

- **B1. Dispatch on a tag duplicated across functions.** A `switch` or
  `Match` on the same discriminant (stage kind, intent kind, question kind) in
  two or more places means every new variant needs N edits. Correct: one
  registry or one exhaustive match in one place. **high** when newly
  duplicated; one exhaustive match for a closed set is fine.
- **B2. Hard-coded dependencies in logic.** `fetch`, the OpenCode client, git,
  the filesystem, `process.env`, `Date.now()` or `Math.random()` called inside
  logic instead of a `Context.Service` provided by a `Layer` (Clock and Random
  are already services). **medium**; **high** for clock or randomness in logic
  that needs deterministic tests.
- **B3. Closed for extension.** The diff introduces a central function that
  must be edited for each new case. **medium**.
- **B4. Over-abstraction.** A service tag with one layer is the idiom; flag
  abstraction beyond it: a factory for one product, generics never varied, an
  event bus for two listeners, a second layer of indirection over a service.
  **medium**.
- **B5. Configuration** (URLs, paths, ports, limits, timeouts, slot counts)
  hard-coded or read from `process.env` inline instead of `Config` read once in
  a layer. **medium**; **high** for endpoints and limits.

## C. Boundaries and layering

- **C1. Module boundaries.** Follow the direction in
  [architecture](../../../docs/architecture.md) and inspect actual lint
  coverage. Check SDK types leaking into `core` through re-exports,
  orchestration importing concrete adapters, and clients learning about
  harness internals through transport contracts.
  **high**.
- **C2. I/O mixed with decisions.** A function that both talks to OpenCode,
  git or a database and decides the task's next step cannot be tested without
  fakes and cannot be reused. Decisions belong in `core` as pure functions over
  data; orchestration coordinates execution of their intents. **high** when the
  decision is domain-relevant; thin adapters are fine.
- **C3. Cycles** between modules or packages, and dynamic imports used to dodge
  them. **medium**.
- **C4. Dependency direction** inside a package: a low-level module importing a
  high-level one. **high**.
- **C5. Scattered resilience.** `Effect.retry`, `Effect.timeout` and backoff
  schedules added at several call sites instead of once in the adapter's layer;
  stacked retries. **medium**; **high** for a second copy in this diff.
- **C6. Module-level mutable state** instead of a `Ref` or a service. **medium**.
- **C7. Side effects at import or at layer construction outside `Effect`.**
  Connecting, spawning, reading the environment or registering handlers at
  module top level or in a layer's synchronous body. Side effects belong in
  `Layer.effect` or `Layer.effectDiscard` with scoped resources. A layer
  rebuilt per call instead of provided once is the same finding. **medium**;
  **high** if other code imports the module only for a type or constant.
- **C8. `Layer.provide` vs `Layer.provideMerge`.** Exposing internal services
  to the whole program by merging where providing was meant. **medium**.

## D. Duplication and dead code

- **D1. Copy-paste**: three or more structurally similar blocks. **medium**;
  **high** if the copies already diverged.
- **D2. Re-implementing an existing utility.** Search the repository first,
  then Effect's modules (`Array`, `Record`, `Option`, `Duration`, `Schedule`,
  `Match`, `Order`) and the platform, before accepting a new helper. **medium**.
- **D3. Dead code**: unused exports, parameters, branches, commented-out code.
  **low**; **medium** if it misleads.
- **D4. Parallel structures kept in sync by hand** (a union type and a separate
  list of its values; a schema and a hand-written type of the same shape).
  Derive one from the other: a `Schema` and its `Type`. **medium**.

## E. Performance (only on per-request, per-item or polling paths)

- **E1. A call per item** (one OpenCode request per message, one git call per
  file) where a batch exists. **high**.
- **E2. Sequential `yield*` of independent effects.** Use `Effect.all` with an
  explicit `concurrency`; unbounded concurrency is its own finding (see
  correctness A3). **high** on paths the user waits on; **medium** elsewhere.
- **E3. Accidental O(n²)**: `includes` or `find` inside a loop over another
  collection. **high** on hot paths.
- **E4. String building in a loop, regex rebuilt per item.** **medium**.
- **E5. Unbounded reads**: the whole session history re-read on every tick, a
  whole file read where a range or stream would do. **high** for growing data.
- **E6. Missing or unbounded caching.** **medium**.
- **E7. Blocking CPU work** on a fiber that serves the RPC or polling loop. **high**.
- **E8. Work inside a lock or transaction** that does not need it (an HTTP call
  inside a SQLite transaction or a semaphore permit). **high**.

## F. Maintainability idioms (only what changes the next reader's cost)

`else` after `return`; `map` used for side effects; positional boolean
arguments; nested ternaries; `console.log` instead of `Effect.log`; a promise
chain mixed with `Effect.gen` in one function; a class with only static members.
**low**, **medium** when the line hides a branch.

## G. Mechanical sweep (verify each hit)

| Search in changed files | Rule | Verdict |
| --- | --- | --- |
| `switch (`, `Match.` on the same discriminant across files | B1 | two or more places → high |
| `Date.now(`, `new Date(`, `Math.random(` outside tests | B2 | clock or randomness in logic → medium/high |
| `process.env` outside a `Config` layer | B5 | medium/high |
| `Effect.retry`, `Effect.timeout` | C5 | more than one site for one adapter → medium/high |
| top-level `const` calling a function with side effects; `Layer.succeed` with an I/O value | C7 | medium/high |
| `yield*` of independent calls in sequence | E2 | high on user-facing paths |
| `.includes(`, `.find(` inside a loop over another collection | E3 | high on hot paths |

Report the sweep in one Linters line ("sweep: N hits, M findings").

## H. Not this zone

Error channel, resources and edge cases (correctness). Signatures, schemas,
docs and names (contract). Tests (test). Secrets and injection (security).
Formatting (oxfmt).

## I. Output addendum: "Impact"

```
- Blast radius: <N> importers of changed exports across <M> modules
- Boundaries: none | <the package or layer crossed>
- Complexity: <worst changed function and why>
```
