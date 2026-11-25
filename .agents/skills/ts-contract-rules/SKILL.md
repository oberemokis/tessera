---
name: ts-contract-rules
description: >-
  Contract review rules for TypeScript and Effect 4 code: exported signatures
  and their Effect<A, E, R> types, schemas and branded ids, tagged errors,
  breaking changes across packages, documentation and comments, and the design
  of new types and their invariants.
---

# Contract rules (TypeScript / Effect 4)

The contract of a function, service or module is its exported signature
(names, types, optionality, the full `Effect<A, E, R>`), what its documentation
promises, and the invariants of the types and schemas it exposes. You check
that the contract is stated, precise and true. Bodies belong to correctness;
you only check whether they agree with the contract. Read the
[review protocol](../ts-review-protocol/SKILL.md) with these rules.

"Exported" means exported from a package's `src/` and reachable from its
`exports`, or from the plugin's `server.ts`. Internal helpers get one level
lower severity unless their shape is non-obvious.

## A. Exported signatures and types

**A1. The effect type is the contract.** For an exported effectful function or
service method, check all three channels:
- `A` is what callers get, not an accidental `unknown` or `void`;
- `E` lists the tagged errors callers can handle; flag `E` widened to
  `unknown`, `Error` or a string, and `E` collapsed to `never` by `Effect.orDie`
  on expected failures;
- `R` exposes only the services the caller is meant to provide; internal
  services leaking into `R` force every caller to know them.
Service methods are defined with `Effect.fn("Service.method")` so traces and
spans carry a name. Missing explicit types on exports whose inferred type
contains `any` or an unintended union: **high**; otherwise **medium**.

**A2. `any` in an exported signature**, including `Effect<any, any, any>`.
Correct: a schema type, `unknown` narrowed at the boundary, or a concrete type.
**high** when it crosses into logic.

**A3. Strings and records where a named type belongs.** An id, path, session id,
task id or closed set typed as `string`; a fixed-key object typed as a
`Record`. Correct: `Schema.brand` for ids that must not be mixed (task id vs
session id), a literal union or a schema for closed sets, a named schema for
repeated shapes. **medium**; **high** when part of the RPC contract or the
package API.

**A4. Return depends on an argument** but the signature returns a union every
caller must narrow. **medium**.

**A5. Assertions compensating for a loose upstream type**: `as`, `as unknown
as`, `!`, `@ts-expect-error` without a reason, `@ts-ignore` (never acceptable
in new code). Fix the source type or decode with a schema. **medium**; **high**
if it hides a real case.

**A6. Erasing generics**: `Function`, `{}`, `object`, `Array<any>`. **medium**.

**A7. Optionality.** `x?: T` versus `x: T | undefined` matters under
`exactOptionalPropertyTypes`; in schemas, an optional key versus a nullable
value versus a missing field. **medium**; **high** when it changes wire data.

**A8. Mutability of exposed data.** Exported arrays and records not
`readonly`; a service returning its internal state for callers to mutate.
**medium**; **high** when mutation corrupts the service.

**A9. Breaking changes.** A changed `Effect<A, E, R>` (adding to `E` or `R`
breaks callers), a renamed or removed export, a changed schema of the RPC
contract (`@oso/contract`) or of persisted task state, a changed package
`exports`. The plugin and the runtime update independently (the plugin reloads
on file change, the runtime on restart), so a contract change must keep the
other side working or be called out. **high**; **critical** if a caller outside
the diff still uses the old form or persisted state can no longer be decoded.

## B. Documentation

**B1. Presence.** An exported function, service or schema with non-obvious
behavior, side effects or failure modes has no doc comment. Types do not state
ordering, idempotency or what happens on interruption. **medium**; **high** at
a package entry point.

**B2. Accuracy.** A doc comment that disagrees with the code (names, defaults,
behavior, failures, ordering, mutation). **high**; **critical** when the lie
concerns failures, idempotency or concurrency.

**B3. Completeness for non-trivial contracts.** Failures are in `E`; document
what types cannot say: preconditions, defects the function can die with,
behavior on interruption, retries, and anything it silences. Only what is
missing and true. **medium**.

## C. Comments

Comments explain why, not what. Flag a comment that is wrong (**high**), that
restates the code (**low**), a non-obvious decision without its reason (a magic
number, a deliberate `Effect.ignore`, a disabled lint rule, a workaround for an
OpenCode or Effect behavior) (**medium**), a TODO without a reason (**low**),
commented-out code (**low**).

## D. Type and schema design (new or substantially changed)

For each such type or schema, list its invariants and rate encapsulation,
invariant expression, usefulness and enforcement from 1 to 10; report only
types scoring 5 or less on any dimension, otherwise "type design OK".

- Closed sets as literal unions or schemas, not free strings.
- Ids branded with `Schema.brand`.
- Mutually exclusive states as a tagged union (`_tag`) handled exhaustively,
  not a bag of optional fields; task status and question kinds especially.
- Errors as tagged classes (`Data.TaggedError` or `Schema.TaggedError`) with
  the fields callers need, not strings.
- Invariants enforced at construction: data enters through
  `Schema.decodeUnknown*` or a `Schema.Class` constructor; no path builds an
  instance with a cast.
- One source of truth: the TypeScript type derived from the schema, not
  written next to it.

**medium** by default; **high** when an invalid value can reach persisted state,
the RPC contract or an OpenCode request.

## E. Naming as contract

A name that promises something the code does not do: `getTask` that creates
one, `isReady` that returns an effect, `data` or `result` for a domain concept
crossing a package boundary. **medium**.

## F. Checks for this zone

Use `bun run check` output and the TypeScript configuration. Inspect callers of
a changed export with a search when no rule covers it. A pinned-compiler probe
may settle a type claim when execution is authorized.

## G. Output addendum: "Contract table"

```
- `packages/x/src/file.ts::name` — A: ok | <gap> — E: ok | <gap> — R: ok | <gap> — docs: ok | missing | stale — notes
- `packages/x/src/file.ts::TypeName` — design enc/expr/use/enf = n/n/n/n — invariants: <list or none>
```
