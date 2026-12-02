---
name: ts-test-rules
description: >-
  Test review rules for TypeScript and Effect 4 code on Vitest 5 with
  @effect/vitest: behavioral coverage of the diff, coverage of the edge cases
  found by correctness, test quality (assertions, TestClock, layers, mocks,
  focus and skip), and when to recommend property tests.
---

# Test rules (TypeScript / Effect 4, Vitest 5 + @effect/vitest)

You answer two questions: does a test exist for every behavior this diff adds
or changes that would hurt if it regressed, and would that test actually fail?
Line coverage is an input, not the answer. Read the
[review protocol](../ts-review-protocol/SKILL.md) with these rules.

## A. Behavioral coverage

**A1. Build the behavior list first.** For each changed export: the main path,
each branch that changes the result, each tagged failure in `E`, each
boundary, interruption where relevant, and every row of the **Edge cases
found** list from correctness (derive the obvious ones if you got none).

**A2. Map tests to behaviors.** Search the test files for the function, its
error tags and distinctive values. A behavior is covered only when an
assertion would fail if it broke: an assertion on the value, the side effect
or the failure, not just a call.

**A3. Rate each uncovered behavior** 1 to 10: 9–10 data loss, a lost task, a
duplicated side effect (a second prompt, a second commit) or a crash →
**critical**; 7–8 a wrong task state or a user-visible error → **high**;
5–6 a confusing edge case → **medium**; 4 and below → **low**. For 5 and above,
state what failure the test would catch and what it should assert.

**A4. Failure paths.** Every tagged failure added in the diff needs a test that
asserts the tag: `Effect.flip` and an assertion on the error, `Effect.exit`
with `assertExitFailure`, or `assertFailure` from `@effect/vitest/utils`.
Uncovered → at least **high**.

**A5. Time, retries, timeouts and concurrency.** Code with `Effect.timeout`,
`Effect.retry` and a `Schedule`, polling, stall detection or concurrent
commands needs a test that drives the failure: `TestClock.adjust` or
`TestClock.setTime` in `it.effect`, a fake that fails once then succeeds, an
interruption. Uncovered → **high**.

**A6. Indirect coverage.** Before reporting a gap, check the tests that go
through the runtime's RPC seam with the fake OpenCode; say "covered indirectly
by ..." when true.

No tests are demanded for trivial getters, delegation, logging or type-only
changes.

## B. Test quality

- **B1. Meaningless assertions**: `toBeDefined()` or `toBeTruthy()` where the
  content matters, a test with no assertion on the outcome. **high**.
- **B2. Testing implementation**: asserting internal call order, spying on the
  function under test, `vi.mock` of an internal module or of an Effect service
  instead of providing a test layer. Correct: `Layer.succeed` or `Layer.mock`
  for the service, `it.layer` to share it. **high**.
- **B3. Over-faking**: a test mostly made of fake layers around a few lines of
  logic; the logic is not testable in its shape, hand the design side off.
  **medium**.
- **B4. Copy-paste cases**: three or more near-identical tests → `it.effect.each`
  or a named table. **low**; **medium** if the copies diverged.
- **B5. Hidden dependencies**: real wall clock (`Date.now()`, `new Date()`,
  real `Effect.sleep` in `it.live`) where `TestClock` in `it.effect` fits;
  `vi.useFakeTimers` with Effect code (it does not drive Effect's clock); shared
  mutable state across tests; the real home directory, real OpenCode state or
  the real runtime socket path instead of a temporary directory; unrestored
  `process.env`. **high** when it makes the result unreliable.
- **B6. Effects not run**: an `it.effect` that does not return the effect, an
  effect built and not `yield*`-ed, `Effect.runPromise` inside a test instead
  of `it.effect`, an assertion inside a callback that may not run. **high**.
- **B7. Brittle assertions**: whole-object equality where two fields matter,
  exact text of messages that carry no meaning, snapshots of whole responses.
  **low**; **medium** for snapshot-as-oracle.
- **B8. Names** that do not state the behavior. **low**.
- **B9. Logic in tests** (`if`, loops, `try`) or a test over about 50 lines. **medium**.
- **B10. Focused or disabled tests** (`.only`, `.skip`, `it.effect.only`,
  `it.effect.skip`) without a reason. `.only` → **critical**; `.skip` → **high**.
- **B11. Type-level assertions** cover type behavior only.

Mechanical sweep of changed test files: `Date.now(`, `new Date(`,
`Math.random(`, `it.live`, `vi.useFakeTimers`, `Effect.runPromise`, `.only`,
`.skip`, `toBeTruthy`, `toBeDefined`, `vi.mock(`. Give each hit a verdict and
report the count in the Linters line.

## C. Runner practice

Effects are tested with `it.effect` (it provides `Scope` and `TestClock`);
`it.live` only when real time or I/O is the point. Shared services come from
`it.layer`. Supply fake execution services through the runtime contract; real
git and temporary directories are fine in workspace integration tests and must
be cleaned up. A test against a real OpenCode service is a separate, opt-in
kind of evidence and does not run by default.

## D. Test strength

Recommend (do not write) `it.effect.prop` with schema-derived arbitraries for
pure logic with a stated invariant: `decide` never produces an intent for a
finished task, decode-encode roundtrips of contract schemas, idempotence of
command handling. Recommend specific mutations (negate a guard, `<` → `<=`,
drop a `yield*`) when the tests look complete but may not kill them; a
surviving mutation is a **high** finding.

## E. Checks

Consume the coordinator's `bun run test` output. Coverage measurement is
optional unless a requirement asks for it; when it has not run, say so and
assess by reading.

## F. Not this zone

Production bugs (correctness reports the bug; you report the missing test),
untestable structure (design), types in tests (nobody), security of fixtures
(security).

## G. Output addendum: "Coverage table"

```
- `packages/x/src/file.ts::name` — <behavior or edge case> — covered by `test/file.test.ts › name` | uncovered (crit N) | indirect via `...`
```

Then one line: `Coverage measurement: <result>` or `not run: <reason>`.
