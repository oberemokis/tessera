# Tessera

Tessera is a local platform for composing engineering harnesses, from project
specifications to verified code changes, research reports and measured comparisons.
Use the [Tessera CLI or OpenCode plugin](api/README.md) to control a run.
The CLI also works in an Orca terminal. The OpenCode service executes agent work.

## Documentation

- [Documentation index](docs/README.md)
- [Platform design and open questions by topic](docs/specs/manifest.json)
- [Architecture and flat modules](docs/architecture.md)
- [Execution and recovery](docs/execution.md)
- [Decisions and open questions](docs/decisions.md)
- [Local server stack](docs/development.md)

The local server stack uses Node 24, Effect, PostgreSQL and DBOS.
See the [implementation plan](docs/PLAN.md) for available work and proposals.

## Checks

[CI](.github/workflows/ci.yml) runs on every push to `main` and on every pull
request. It installs the locked dependencies, OpenCode 2.5.1 and ripgrep, then
runs the full check with PostgreSQL. To run the same check locally, start Docker
and put `opencode` 2.5.1 and `rg` on `PATH`:

```sh
TESSERA_TEST_POSTGRES=1 bun run check
```

CI fails when a test is skipped without an accepted reason. Four platform tests
stay skipped there: two need an Orca executable (`TESSERA_TEST_ORCA`), one needs
a local `node:24-alpine` image (`TESSERA_TEST_CONTAINER=1`) and one needs macOS
(`TESSERA_TEST_SANDBOX=1`). Each run summary lists them with the test counts.

## License

Copyright (c) 2026 Ilya Oberemok

Tessera is licensed under the [Mozilla Public License 2.0](LICENSE) (MPL-2.0).
