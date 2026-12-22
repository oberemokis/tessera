# Tessera local server stack

The server stack runs on one development computer. PostgreSQL is a Docker
service; Tessera will run as a local Bun process alongside OpenCode.
DBOS is an application library, not another container.

## Prerequisites and versions

- Bun 1.5.0, the only JavaScript runtime. It installs dependencies, runs the
  scripts and hosts Tessera. `packageManager` in [package.json](../package.json)
  pins the release, and `bun run check` first stops on any other version.
  Node.js is not needed; see the [decision](decisions.md#bun-as-the-only-runtime).
- Docker with Compose and a running engine.
- Git for worktrees; OpenCode 2.5.1 for the [remote probe](decisions.md#opencode-remote-capabilities).

Direct npm dependencies are pinned in [package.json](../package.json), with
transitive versions in `bun.lock`. Effect, its Node platform, PostgreSQL driver
and OpenTelemetry bridge use 4.2.1. DBOS uses 5.7.0; the OpenCode SDK and plugin
use 2.5.1. PostgreSQL uses `postgres:18.7-alpine`.

OpenTelemetry SDK 3.1.2 uses API 1.10.0 and the unified
`@opentelemetry/sdk-trace` package. Upgrade the SDK and Effect bridge together.
The Node type declarations target Node 26, so verify new `node:` APIs on Bun.

[bunfig.toml](../bunfig.toml) keeps `.env` files of the working directory out of
the process, turns off package downloads at run time and runs package executables
on Bun although their first line names Node.js. `bun run` reads it. Start a
package executable through `bun run` or `bun --bun`, not by its path.

## Setup

Run from the repository root:

```sh
bun install --frozen-lockfile
bun run stack:setup
bun run stack:up
bun run stack:check
bun run check
```

`stack:setup` creates an ignored `.env` with a random password and owner-only
permissions, preserving an existing file. [.env.example](../.env.example)
lists the supported variables. Keep the generated credentials local. If you set
your own password with a `$`, write it as `\$` inside double quotes
(`"pa\$word"`): both Bun and Compose expand `$NAME`. Choose the password before the
first `stack:up`. An existing database keeps the password it was created with, so
after any later edit the value in `.env` must still read as that password.

The PostgreSQL container is named `tessera`. It listens on `127.0.0.1:55432`
by default. Change `POSTGRES_PORT` in `.env` if needed.
New setups use `tessera` for the Compose project, database and user.
The named volume `tessera_postgres-data` preserves data across
container recreation. Database initialization variables apply only when the
volume is empty: changing a password, user or database in `.env` does not
modify existing database credentials or create a new database.

**Existing installations:** keep the original `.env`. Without
`COMPOSE_PROJECT_NAME`, Compose groups the `tessera` container under
`opencode-orchestrator` and reuses `opencode-orchestrator_postgres-data`.
Keep the existing `orchestrator` database and user. Changing the project name
selects a different volume and does not migrate data.

Temporary containers have unique suffixes so concurrent runs can coexist:

- `tessera-test-postgres-<id>` for PostgreSQL integration tests.
- `tessera-workspace-<id>` for isolated workspace commands.
- `tessera-recovery-postgres-<id>` for the [recovery probe](experiments/recovery-probe.mjs).

Useful commands:

```sh
bun run stack:status
bun run stack:down
bun run stack:up
```

`stack:down` stops and removes the container and network, retaining the volume.
Do not add `--volumes` unless intentionally deleting local database data.
The development database role owns the instance; production roles, credentials
and remote access are separate deployment work.

## What the smoke check proves

`stack:check` loads the OpenCode SDK, starts DBOS, and runs an
Effect SQL query inside a durable step. It checks the workflow's result and
persisted success status, and verifies that the Effect span reaches an
in-memory OpenTelemetry exporter. The SQL step times out after 10 seconds
and does not retry. The check reports success only after DBOS shuts down
and the runtime is disposed. Multiple failures are reported together.
The command has a 60-second process deadline, including cleanup; if database
retries or shutdown stall, it terminates with a nonzero exit code.

The command creates DBOS tables and workflow records in the dedicated
`stack_check` schema of the configured database. It is an opt-in integration
check, separate from `bun run check`, which does not require Docker.

It does not start OpenCode, call a model or execute an agent task. SDK loading
does not prove remote API compatibility. Crash recovery, cancellation,
reconciliation and shared transaction semantics still need the scenarios in
[Execution and recovery](execution.md). No telemetry collector is started;
the smoke trace remains in memory.

## Dependency boundaries

- OpenCode's packages bring their own Effect 4.1.0. Use the Promise/data
  boundary rather than sharing Effect values with harness Effect 4.2.1.
- In OpenCode 2.5.1, `@opencode/sdk` exposes embedded execution;
  `@opencode/client` provides the remote-service client. The adapter will use
  the latter for the external service; SDK import is only a packaging check.
- Bun reports a TypeScript peer warning from OpenCode's transitive
  `bun-ffi-structs` (`^5`, while this project uses 7.0.2). Project type checking
  and the SDK import pass; embedded execution is not validated.
- Bun blocks the transitive `@parcel/watcher` source-build install script.
  Leave it blocked for this setup; the stack check does not need it.

The module directories remain documentation scaffolding. Installation does
not implement the harness or automatically load a plugin into OpenCode.
