---
name: tessera-dependency-management
description: "Evaluate, update or troubleshoot Tessera dependencies, runtime compatibility, peer requirements or lockfile drift."
---

# Dependency management

Read package.json, bun.lock, .node-version and docs/development.md. Separate direct catalog pins from transitive versions. Confirm Node runtime compatibility beyond type declarations.

Review upstream release notes, peer ranges, exports and installation scripts. Use Bun for authorized changes. Keep related packages compatible and inspect the lockfile for unexpected churn.

## Verify

Verify typecheck, tests and the affected runtime boundary. Report remaining peer warnings, skipped scripts and untested integrations. Refresh version documentation where owned.

## Example

The OpenCode SDK can resolve a different Effect version. Do not pass runtime Effect values across that boundary just because types compile.
