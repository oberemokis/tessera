# Agent instructions for OpenCode Orchestrator

OpenCode Orchestrator is a harness for OpenCode V2. The user leads tasks from the main chat. Each task runs in its own root OpenCode session inside a separate git worktree, and a separate runtime process drives the task route, the questions to the human in the TUI and recovery after failures.

The implementation is being rewritten from scratch. Earlier implementations live only in Git history: tag `v0.1.0` and commit `b1eae7a` hold the last code, commit `06690fa` the last documents. They are evidence of what was tried and observed, not requirements. Product requirements will live in `docs/` once written.

## Sources of truth and precedence

- Explicit instructions from the user in the current conversation define scope and come first.
- This file is the canonical project instruction; `CLAUDE.md` imports it. Project skills live in `.agents/skills/`, reviewer roles in `.agents/agents/`, shared memory in `.agents/memory/`.
- In this repository the project instructions, skills and roles take precedence over user-level instructions and skills (`~/.claude/CLAUDE.md`, `~/.claude/skills`, `~/.agents/skills`, `~/.config/opencode`). User-level references to skills that are not project skills do not apply here; those skills are denied in `.claude/settings.json` and `.opencode/opencode.json`. The exceptions are `grill` and `humanizer`, which the user invokes manually.
- User-level rules that do not conflict with this file still apply, including tool choice, model choice, privacy and authorization rules.

## Language

Everything in the repository is English: code, comments, documentation, agent instructions, skills, memory notes and commit messages. Chat replies follow the user's language.

## Task workflow

Use [work](.agents/skills/work/SKILL.md) to start, continue and complete a task, and [commit](.agents/skills/commit/SKILL.md) to prepare a commit. Load only the references the current step needs.

- There are no issues, task branches or pull requests. Work is committed directly on `main`, one change per commit.
- Every commit that changes code first passes a correctness review; every push first passes the full review of the unpushed commits. Routing, roles and verdicts are in [review-orchestration](.agents/skills/review-orchestration/SKILL.md).
- Push only on the user's explicit instruction. A `BLOCK` verdict stops the push until the fix is committed and the affected roles re-review it. `WARN` findings are reported, and the push waits for the user's decision.
- Reviewer memory notes are committed separately, right after the review, never mixed with code.
- The task brief and the completion report stay in the chat. A handoff file (`.handoff/HANDOFF.md`, ignored by Git) is written only when work moves to another session.
- Deliver the assigned result with verifiable evidence. Preserve unrelated changes in the working tree. A planning-only request does not authorize implementation.

## Accepted architecture boundaries

The package skeleton has been removed. Root-level layer directories are documentation scaffolding; [README.md](README.md#layers) indexes their planned responsibilities. They do not define packages or processes. The package boundaries below remain the intended architecture for future implementation; mapping the logical layers to packages is still open.

- Six packages with a fixed dependency direction, enforced by `no-restricted-imports` in `.oxlintrc.json`:

  | Package | Owns | May depend on |
  | --- | --- | --- |
  | `@oso/core` | Pure logic: task state, `decide(state, event)`, workflow schema, stage kinds | `effect` only; no I/O, clocks, processes or platform |
  | `@oso/contract` | RPC contract between the runtime and the plugin, socket client | `effect` |
  | `@oso/opencode` | Adapter to the OpenCode service HTTP API and its schemas | `effect`, no `@oso/*` |
  | `@oso/testing` | Fake OpenCode for tests | `@oso/opencode` |
  | `@oso/runtime` | The long-lived process: engine, queue, intents, git, SQLite, RPC server, CLI, autostart | `core`, `contract`, `opencode`; `testing` in tests only |
  | `@oso/plugin` | OpenCode plugin: `server.ts`, later `tui.tsx` | `contract` and `@opencode/plugin` only |

- Effect 4 (`effect` 4.1.5) is the foundation. Schemas use Effect Schema, never zod. Services are `Context.Service` with `Layer`; failures are tagged errors in the error channel. Effect 4 renamed many Effect 3 APIs: verify names against the installed version, not against memory (see `.agents/memory/project/`).
- Bun 1.3.5 manages packages and runs scripts. TypeScript 7.0.2 only type-checks (`noEmit`, `erasableSyntaxOnly`, `.ts` import extensions). Tests run on Vitest 5 with `@effect/vitest`. oxlint and oxfmt lint and format.
- Packages export `src/*.ts` without a build step: OpenCode runs on Bun and loads TypeScript directly.
- The target host is OpenCode 2.4.x in service mode. The plugin is loaded from its directory path in the user's global OpenCode configuration.
- Open: whether the runtime process runs on Node 24 or on Bun. Do not choose platform packages (`@effect/platform-*`, SQLite drivers) before the user decides.

## Validation

Run `bun run check` (lint, format check, type check per package, tests) after code changes and report its actual outcome. Never claim a check that did not run; an unrun check is a stated limitation. Details are in the [validation guide](.agents/skills/work/references/validation.md).

Repository-maintained agent tools are written in TypeScript and run through `bun run <script>`.

## Memory

- `.agents/memory/project/` holds confirmed facts about this repository and its environment (OpenCode, Effect, Bun, hosts) that any role needs. Each reviewer role owns `.agents/memory/<role>/`.
- Read the relevant index (`MEMORY.md`) before work in its area. Current instructions and owning sources take precedence over a note; a note records a past observation.
- Write only confirmed, reusable facts: one topic per file, with the source and date, why it matters and how to apply it, and one line per entry in `MEMORY.md`. Update an existing note instead of duplicating it. No secrets, transcripts, speculation or task status.
- Facts about this repository go only here. The host's private memory (for example Claude's) keeps only the user's working preferences.

## Context tools

Prefer lean-ctx tools for orientation, reads, search and commands when they are available; see the [lean-ctx guidance](.agents/skills/work/references/lean-ctx.md).

Keep secrets and credentials out of Git, memory and logs.
