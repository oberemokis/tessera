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

## License

Copyright (c) 2026 Ilya Oberemok

Tessera is licensed under the [Mozilla Public License 2.0](LICENSE) (MPL-2.0).
