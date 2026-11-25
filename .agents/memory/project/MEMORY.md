# Project memory

- [Effect 4 API names and packaging](knowledge_effect4_api.md) — Effect 3 names absent in effect 4.1.5, where the typings live, @effect/vitest needs Vitest 5, @opencode/plugin pins Effect 4.1.0.
- [OpenCode 2.4.x plugin hosting](knowledge_opencode_plugin_host.md) — plugin by directory path, reload rules, one instance per location, the service is a Bun binary without Node on PATH.
- [OpenCode TUI visibility of plugin output](knowledge_opencode_tui_visibility.md) — synthetic messages show only their description, command layers need mode global, available TUI slots and navigation.
- [OpenCode 2.4.1 session API for a runtime](knowledge_opencode_session_api.md) — message history paging without a tail cursor, tool parts change status in place, the event stream is lossy.
- [Runtime process pitfalls on macOS](knowledge_runtime_process.md) — 104-byte socket path limit, single-owner socket probing, serialized autostart.
- [Agent host wiring for this repository](knowledge_agent_hosts.md) — how Claude Code and OpenCode find project instructions, skills and roles, and the per-name deny lists.
