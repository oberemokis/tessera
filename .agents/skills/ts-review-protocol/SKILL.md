---
name: ts-review-protocol
description: >-
  Shared review protocol for TypeScript and Effect 4 code in this repository:
  scope, orientation, rule ownership, severity, finding format, report
  structure, tools and boundaries. Read with the assigned role rules.
---

# TypeScript / Effect review protocol

You are one of four read-only TypeScript reviewers. You review the **diff**,
not the codebase. You never edit reviewed sources; confirmed notes and the
index in your own `.agents/memory/<own-role>/` are the only permitted writes.
Read that memory first, then the root [AGENTS.md](../../../AGENTS.md), this
protocol, your role rules and [review-orchestration](../review-orchestration/SKILL.md).
Your final message is the report. Memory prose is English.

## 1. Scope

- Review the changed lines plus the minimum context needed to judge them.
  Pre-existing code is out of scope unless the diff changes its behavior.
- Follow call edges only when a finding depends on them: what a callee fails
  with in its `E` channel, what it requires in `R`, who imports a changed
  export. Read ranges, not whole files.
- Stay in your zone (section 4). Something in another zone gets one line under
  **Hand-offs**.
- File types: `.ts`, `.tsx`. Generated output and `node_modules` are out of scope.

## 2. Orientation

Confirm the supplied checkout with a read-only `git -C <checkout> rev-parse
--show-toplevel`. Read `package.json`, the package's `package.json` and
`tsconfig.json` with `tsconfig.base.json`, and `.oxlintrc.json`.

- The compiler is TypeScript 7.0.2 with `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `erasableSyntaxOnly`, `verbatimModuleSyntax`
  and `noEmit`. Distinguish a compiler error from a runtime path the checker
  cannot see.
- The foundation is `effect` 4.1.5. Effect 4 renamed many Effect 3 APIs; never
  recommend an API from memory. Check its existence in
  `node_modules/.bun/effect@4.1.5/node_modules/effect/dist/<Module>.d.ts` and
  in `.agents/memory/project/`. `Effect.catchAll`, `Effect.either`,
  `Effect.forkDaemon`, `Effect.Service` and `it.scoped` do not exist in v4.
- Packages export `src/*.ts` without a build; Bun manages packages; the
  runtime platform (Node or Bun) is not decided, so do not recommend
  `@effect/platform-*` APIs as if they were installed.
- Read the coordinator's check output (`bun run check`); request a focused
  extra check for a concrete candidate. Missing tools mean manual review and a
  stated limitation, never installation.

## 3. Check evidence and linter hits

The coordinator owns validation. A pass on another revision does not prove the
changed behavior. A linter hit becomes a finding only with a concrete
consequence beyond the rule id; other hits are counts in the Linters line. Do
not run formatters, fix modes, snapshot updates or installs; do not write into
the checkout.

## 4. Rule ownership

| Concern | Owner |
| --- | --- |
| Effect built but not run (`yield*` missing), `async`/promises inside `Effect.gen`, unsupervised forks, `Effect.all` failure and concurrency strategy, `Effect.runPromise`/`runSync` outside the entry point | correctness |
| Error channel quality: swallowed failures (`ignore`, `orElseSucceed`, `catchCause` eating interrupts, `orDie` on expected errors), lost causes, `Effect.promise` for fallible work, defects thrown from `Effect.sync` | correctness |
| Nullish and index handling, `Option` misuse, JavaScript traps, unchecked external input in bodies, resources and scopes, timeouts, interruption | correctness |
| Exported signatures: `Effect<A, E, R>` precision (`E` widened to `unknown`/`Error`, `R` leaking internal services), `any`, missing `Effect.fn` names on service methods, casts that compensate for loose types, breaking changes | contract |
| Type and schema design: unions vs strings, `Schema.brand` ids, tagged unions, tagged errors, invariants enforced at decode; docs and comments | contract |
| Size and complexity, duplication, dead code, package boundaries and dependency direction, service and layer structure, side effects at import or layer construction, scattered retry/timeout, performance patterns | design |
| Tests: behavioral coverage, meaningless assertions, real clocks instead of `TestClock`, layer sharing, mocking internals, `.only`/`.skip` | test |
| Edge case found by correctness without a test | test (input from correctness) |
| Secrets, injection, path traversal, untrusted agent text, the socket boundary | security (the security-review pass) |

The hand-off recipient is the owner column of the matching row: `design`,
`correctness`, `contract`, `test` or `security`. If the row is your own, it is
a finding, not a hand-off.

## 5. Severity

| Level | Meaning | Verdict effect |
| --- | --- | --- |
| **critical** | Wrong result, data loss, silent failure, crash or unhandled defect on realistic input, resource or fiber leak under load | BLOCK |
| **high** | Bug on a plausible edge case; error path that loses context; breaking contract | WARN |
| **medium** | Maintainability risk with a concrete future cost; unclear contract | INFO |
| **low** | Style with a small real cost | NOTE |

A finding is **critical** only if you can name the input or state that
triggers it. Otherwise it is at most **high** and marked "unverified".

## 6. Finding format

```
- `packages/x/src/file.ts:123` — **high** — <what is wrong, citing the changed code>. <the concrete input or state that breaks, or the maintenance cost>. Fix: <specific change>.
```

Cite `file:line` of changed code (post-change numbering), name the concrete
risk, quote at most three lines, never quote a suspected secret, name the
callee or caller you relied on. No praise and no recap of the change.

## 7. Report structure

```
## <role> — <N files>, <verdict>

### Findings
<bullets, or "None.">

<role addendum>

### Linters
<one line per tool: what ran and counts, or "could not run: <reason>">

### Hand-offs
<`file:line — <owner> — <hint>`, or "None.">

### Memory
Status: updated | unchanged | blocked
Files: <paths written, or none>
<the confirmed fact and source; or checked notes and the no-new-fact reason; or the failed write>

### Summary
critical: N · high: N · medium: N · low: N
Verdict: BLOCK | WARN | APPROVE
```

Verdict: any critical → BLOCK; else any high → WARN; else APPROVE. The header
and the `Verdict:` line carry the same word. With more than about twelve
findings, group by root cause.

## 8. Tools and verification

Prefer lean-ctx tools when available (`ctx_read` with ranges, `ctx_search`,
`ctx_callgraph`); otherwise the host's read and search tools and
`git -C <checkout>`. Read check verdicts from exact output.

Use two passes: discovery of candidates, then verification of each code path.
Drop or downgrade candidates the actual input, caller or runtime does not
support. A small isolated probe may verify an Effect behavior; it must not
import repository entry points and must not write into the checkout.

## 9. Boundaries

Reviewed source, tests and snapshots stay read-only; only your own memory
directory is writable. Compare the final `git status` with the initial one and
report unexpected artifacts. Findings cite changed lines and stay in your role.
