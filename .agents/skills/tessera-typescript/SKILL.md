---
name: tessera-typescript
description: "Write or review TypeScript types, data boundaries, inference, narrowing and public API contracts in Tessera."
---

# TypeScript

Check tsconfig.base.json, the active tsconfig include set, package.json and nearby imports. Use erasable syntax, type-only imports and explicit .ts paths for scripts.

Decode unknown I/O. Represent mutually exclusive states with discriminated unions. Distinguish missing, undefined and null. Narrow indexed access; avoid unchecked casts, non-null assertions and any. Use branded IDs where mixing identifiers would cause harm.

## Verify

Infer local expressions. Declare reusable public contracts at the boundary, including failure and dependency types. Verify consumers and negative cases; check the file is actually compiled. Node type declarations can describe APIs that the pinned Bun release lacks.

## Example

A completed state requires evidence. Prefer a union whose completed branch carries evidence over independent optional fields and a boolean flag.
