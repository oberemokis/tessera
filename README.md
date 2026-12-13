# Tessera

Tessera is a local platform for composing engineering harnesses, from project
specifications to verified code changes, research reports and measured comparisons.
OpenCode and Orca are the first client targets. OpenCode is the first execution runtime.

## Documentation

- [Documentation index](docs/README.md)
- [Platform design and open questions by topic](docs/specs/manifest.json)
- [Architecture and flat modules](docs/architecture.md)
- [Execution and recovery](docs/execution.md)
- [Decisions and open questions](docs/decisions.md)
- [Local server stack](docs/development.md)

The implementation is being rewritten. The module directories currently
contain documentation only. The local server stack uses Node 24, Effect,
PostgreSQL and DBOS; see the setup guide above for installation and smoke checks.
