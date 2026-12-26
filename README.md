# Tessera

Tessera is a local platform for composing engineering harnesses, from project
specifications to verified code changes, research reports and measured comparisons.
Use the [Tessera CLI or OpenCode plugin](api/README.md) to control a run.
The CLI also works in an Orca terminal. The OpenCode service or Claude Code executes
agent work, as the [runtime guide](runtime/README.md) describes. Orca is the development
environment that shows worktrees and terminals, the CLI and the plugin are clients, and
the OpenCode service and Claude Code are executors.

## Documentation

- [Documentation index](docs/README.md)
- [Platform design and open questions by topic](docs/specs/manifest.json)
- [Architecture and flat modules](docs/architecture.md)
- [Execution and recovery](docs/execution.md)
- [Decisions and open questions](docs/decisions.md)
- [Local server stack](docs/development.md)

The local server stack uses Bun 1.5.0, Effect, PostgreSQL and DBOS.
See the [implementation plan](docs/PLAN.md) for available work and proposals.

## Checks

[CI](.github/workflows/ci.yml) runs on every push to `main` and on every pull
request. It installs the locked dependencies, OpenCode 2.5.1 and ripgrep, then
runs the full check with PostgreSQL. To run the same check locally, start Docker
and put `opencode` 2.5.1 and `rg` on `PATH`:

```sh
TESSERA_TEST_POSTGRES=1 bun run check
```

CI fails when a test is skipped without an accepted reason. The
[list of accepted skips](scripts/test-report.ts) names each test and what it needs: an
Orca executable (`TESSERA_TEST_ORCA`), an installed OpenCode Desktop on macOS
(`TESSERA_TEST_DESKTOP`), an installed Claude Code with a login (`TESSERA_TEST_CLAUDE`),
[lean-ctx 3.12.25](.opencode/handbook.md#project-server) (`TESSERA_TEST_LEAN_CTX=1`),
a local `node:24-alpine` image (`TESSERA_TEST_CONTAINER=1`), macOS
(`TESSERA_TEST_SANDBOX=1`) or Windows. Each run summary lists the skipped tests with the
test counts.

## Git hooks

The hooks are optional and need Git 2.54 or newer. Turn them on for one clone and
its linked worktrees, or off again:

```sh
bun run hooks:setup
bun run hooks:remove
```

- `pre-commit` runs Oxlint and Oxfmt on the staged content of added, changed and
  renamed files. It never edits or stages a file.
- `pre-push` runs `bun run check` in the working tree and warns if that differs from
  a commit you are pushing. The run with PostgreSQL stays in CI.

A failed check or a missing tool stops the commit or push. Setup adds two named hooks
to the clone's own Git configuration, next to the hooks you already have. It leaves
`core.hooksPath` and global settings alone, and stops without changes if the names
`hook.tessera-pre-commit` or `hook.tessera-pre-push` are taken. If your global
`pre-push` hook already runs `.githooks/pre-push`, that check works without setup and
runs once after it.

## License

Copyright (c) 2026 Ilya Oberemok

Tessera is licensed under the [Mozilla Public License 2.0](LICENSE) (MPL-2.0).
