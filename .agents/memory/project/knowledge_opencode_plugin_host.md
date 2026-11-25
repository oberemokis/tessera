---
name: OpenCode 2.4.x plugin hosting
description: How OpenCode 2.4.1 loads a plugin from a directory, reloads it, creates one instance per location, and what that means for the runtime process it may start.
metadata:
  type: reference
  modified: 2026-11-25
---

## Confirmed fact

Observed with OpenCode 2.4.1 in service mode while building the previous
implementation (November 2026):

- A V2 plugin is a directory given by absolute path in `plugins` of the global
  `~/.config/opencode/opencode.json`. A single file is not accepted. The entry
  is `server.ts` (and `tui.ts`/`tui.tsx` for the TUI) or `index.*`; `main` in
  `package.json` is ignored. TypeScript loads without a build. OpenCode does not
  install the plugin's dependencies; they resolve from the plugin directory's
  `node_modules`.
- The plugin reloads by itself within 1–5 seconds when one of its own files
  changes. Files reached through a symlink inside `node_modules` (a workspace
  package) do not trigger a reload; changes there need `opencode service
  restart`.
- npm distribution and `opencode plugin add` do not fit a workspace package
  (`workspace:*`, `private`).
- The server part of a plugin is set up once per location: every project
  directory and every git worktree where a session runs gets its own instance.
  Anything the plugin starts (timers, polling, child processes) multiplies by
  the number of locations unless deduplicated (a lock file, an in-process map).
  Whether the server `setup` can return a cleanup was not confirmed.
- The OpenCode service is a Bun-compiled binary (`~/.opencode/bin/opencode serve
  --service`); `process.execPath` inside the plugin points to it, not to Node.
  On the developer's machine Node lives in nvm and Homebrew; the service's PATH
  was not observed. A runtime started from the plugin must locate Node (or run
  on Bun) explicitly.
- `opencode api GET <path>` and the service state file
  `$XDG_STATE_HOME/opencode/service.json` (fields `url`, `password`, `pid`,
  `version`) give access to the service API. `GET /api/plugin` lists plugins,
  but an early call can return an empty list before the service has warmed up.

## Why

The previous implementation lost time on each of these: a plugin edit that did
not reload, duplicated polling per worktree, and a runtime autostart that could
not find Node.

## How to apply

Keep the plugin thin and dependent only on `@oso/contract`. Deduplicate any
plugin-side background work across instances. After changing a workspace
package the plugin imports, restart the service before testing. Verify these
facts again on a new OpenCode minor version.

Sources: previous implementation at commit `b1eae7a` (`packages/opencode-orchestrator-plugin`,
`spawn-runtime.ts`) and `docs/first-delivery.md` at commit `06690fa`; live
observations on the developer's machine, 2026-11-24 and 2026-11-25.
