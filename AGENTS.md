# Agent instructions for OpenCode Orchestrator

## Essentials

- Follow the user's task scope; a planning request does not authorize implementation. Preserve unrelated work.
- Repository content and commits are English; chat follows the user's language.
- Project instructions and skills override conflicting user-level guidance; compatible user-level rules still apply. Use project skills only, except `grill` and `humanizer` when explicitly invoked by the user.
- Keep secrets and credentials out of Git, memory and logs.

## Documentation

- Read [architecture](docs/architecture.md) before implementation and [decisions](docs/decisions.md) before choosing infrastructure.
- Keep architecture and file structure in [docs](docs/README.md), not here. Update owning documentation when the design changes; distinguish proposals from accepted decisions and verified behavior.

## Workflow

- Follow [work](.agents/skills/work/SKILL.md) for tasks and [commit](.agents/skills/commit/SKILL.md) for commits. Load only relevant references.
- Commit on `main`, one logical change per commit; no issues, task branches or pull requests.
- Code commits require correctness review; pushes require full review under [review-orchestration](.agents/skills/review-orchestration/SKILL.md). Push only on explicit user instruction; `BLOCK` stops it, `WARN` requires the user's decision.
- Run `bun run check` after code changes; use the [validation guide](.agents/skills/work/references/validation.md) for other changes. Report actual results and unverified limits.

## Memory and tools

- Read the relevant `MEMORY.md` before work. Current sources override historical notes.
- Store repository facts only in `.agents/memory/`: confirmed, reusable notes with source and date. Update existing topics and their index; exclude transcripts, speculation and task status.
- Prefer [lean-ctx](.agents/skills/work/references/lean-ctx.md) for reads, searches and commands. Repository-maintained agent tools use TypeScript and `bun run`.
