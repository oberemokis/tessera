---
name: Agent host wiring for this repository
description: How Claude Code and OpenCode discover this repository's instructions, skills and roles, and what they cannot do.
metadata:
  type: reference
  modified: 2026-11-25
---

## Confirmed fact

Claude Code (documentation at code.claude.com, read 2026-11-25):

- Project skills are discovered only under `.claude/skills/<name>/SKILL.md`,
  not under `.agents/skills/`. A per-skill symlink to another directory is
  supported; a symlink of the whole `.claude/skills` directory is not
  documented. This repository links each project skill.
- `@AGENTS.md` inside `CLAUDE.md` imports the file regardless of the setting
  that controls automatic reading of `AGENTS.md`.
- Permission rules are evaluated deny, then ask, then allow; an allow cannot
  carve an exception out of a deny. There is no "deny all user skills except
  project skills" rule: each user-level skill is denied by name with
  `Skill(<name>)` and hidden with `skillOverrides: { "<name>": "off" }`, and
  each user-level agent with `Agent(<name>)`. A skill installed later is not
  denied until it is added.
- Project subagents are discovered under `.claude/agents/` and need `name` and
  `description` frontmatter; symlinked agent files are not documented. The
  reviewer roles here are therefore not registered; the coordinator passes their
  paths to a general-purpose agent.
- An agent cannot write `.claude/settings.json` in this environment: a
  PreToolUse hook blocks changes to host configuration. The user edits it.

OpenCode (project `.opencode/opencode.json`): `"skills": ["./.agents/skills"]`
adds project skills; `policies` with `skill.use` deny `*` followed by allows
per name restricts skills, a pattern used by another repository of the same
user. Denying user-level subagents with `permissions` action `subagent` comes
from the previous plugin's agent definition and is not yet verified at project
level.

## Why

Without this, a project skill silently fails to load in Claude Code, or a
user-level skill with conflicting rules stays active.

## How to apply

When adding a project skill: create `.agents/skills/<name>/SKILL.md`, link
`.claude/skills/<name>`, allow it in `.opencode/opencode.json`. When the user
installs a new user-level skill, add it to the deny lists. Verify loading in a
fresh session (`/skills` in Claude Code).

Sources: https://code.claude.com/docs/en/skills.md,
https://code.claude.com/docs/en/permissions.md,
https://code.claude.com/docs/en/settings-reference.md,
https://code.claude.com/docs/en/sub-agents.md, https://code.claude.com/docs/en/memory.md;
the hook message observed on 2026-11-25.
