# Validation and evidence

Choose checks for the actual change and the current checkout. Assess observable
outcomes, not just a successful tool invocation or a check's name.

## Commands

From the repository root:

```sh
bun run check      # lint, format check, type check, tests
bun run lint       # oxlint --deny-warnings and oxfmt --check
bun run typecheck  # tsc -p tsconfig.json (noEmit)
bun run test       # vitest run
bun run format     # oxfmt, rewrites files
git diff --check
```

Inspect the scripts in `package.json` before invoking anything else; do not
claim a planned command already exists. Read the exact exit code and output,
not a compressed summary, before reporting a pass.

## What a change needs

- Code: `bun run check`, plus tests that observe the changed behavior on the
  agreed seam. Do not add tests that only mirror internals.
- Import boundaries: inspect actual oxlint coverage against
  `docs/architecture.md`; legacy package rules do not cover the flat modules.
  When a rule changes, prove it on a temporary file with a forbidden import,
  then remove the file.
- Concurrency, recovery, idempotency and time need tests with observable
  consequences; in Effect code use `TestClock` instead of real sleeps.
- Behavior of OpenCode itself (session API, plugin loading, TUI) is proven only
  against a real service of the pinned version. A fake service proves our code
  against our understanding of the API, not the API.
- Documentation, skills and configuration: `bun run lint` (formatting of JSON),
  `git diff --check`, and a read of every changed link and path.
- New or untracked files: `git diff --check` does not cover them; inspect them.

## Reporting

State the command, its actual result and the revision (commit or base commit
plus uncommitted changes). A relevant edit invalidates earlier passes; rerun the
affected checks. A check that did not run cannot pass. Mocks, fakes, documents
and real integrations are different kinds of evidence and do not replace each
other.
