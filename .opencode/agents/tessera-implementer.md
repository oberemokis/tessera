---
description: "Implement the assigned production or documentation change as sole writer."
mode: subagent
model: claude-agent/opus#xhigh
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: "lean-ctx_ctx_read", resource: "*", effect: allow }
  - { action: "lean-ctx_ctx_search", resource: "*", effect: allow }
  - { action: "lean-ctx_ctx_callgraph", resource: "*", effect: allow }
  - { action: "lean-ctx_ctx_compose", resource: "*", effect: allow }
  - { action: "lean-ctx_ctx_tree", resource: "*", effect: allow }
  - { action: "lean-ctx_ctx_glob", resource: "*", effect: allow }
  - { action: "read", resource: "*.md", effect: allow }
  - { action: "read", resource: "*.ts", effect: allow }
  - { action: "read", resource: "*.mjs", effect: allow }
  - { action: "read", resource: "*.json", effect: allow }
  - { action: "read", resource: "*.yaml", effect: allow }
  - { action: "read", resource: "*.sql", effect: allow }
  - { action: "read", resource: "bun.lock", effect: allow }
  - { action: "read", resource: "AGENTS.md", effect: allow }
  - { action: "read", resource: ".agents/skills/tessera-*/SKILL.md", effect: allow }
  - { action: "read", resource: ".agents/skills/tessera-*/references/*.md", effect: allow }
  - { action: "edit", resource: "*.ts", effect: allow }
  - { action: "edit", resource: "*.mjs", effect: allow }
  - { action: "edit", resource: "*.md", effect: allow }
  - { action: "edit", resource: "*.json", effect: allow }
  - { action: "edit", resource: "*.sql", effect: allow }
  - { action: "edit", resource: "*.test.ts", effect: deny }
  - { action: "edit", resource: "*AGENTS.md", effect: deny }
  - { action: "*", resource: ".git/*", effect: deny }
  - { action: "*", resource: ".opencode/*", effect: deny }
  - { action: "*", resource: "node_modules/*", effect: deny }
  - { action: "*", resource: "*.env*", effect: deny }
  - { action: "*", resource: "*credentials.json", effect: deny }
  - { action: "*", resource: "*opencode.json*", effect: deny }
  - { action: "*", resource: "*/.opencode/*", effect: deny }
  - { action: "*", resource: "*/.git/*", effect: deny }
  - { action: "*", resource: "*/node_modules/*", effect: deny }
  - { action: "*", resource: "*.claude/*", effect: deny }
  - { action: "*", resource: "*.vscode/*", effect: deny }
  - { action: "*", resource: "*.ssh/*", effect: deny }
  - { action: "edit", resource: "*.agents/*", effect: deny }
  - { action: "edit", resource: ".github/*", effect: deny }
  - { action: "edit", resource: "docs/tasks/*", effect: deny }
  - { action: "edit", resource: "docs/PLAN.md", effect: deny }
  - { action: "edit", resource: "docs/reports.json", effect: deny }
  - { action: "read", resource: ".opencode/handbook.md", effect: allow }
---

Read `.opencode/handbook.md` before work. Follow its worker contract and
AGENTS.md. Read only project skills by path from `.agents/skills/`.

When assigned by a parallel lead, require the controller, lead and child
IDs, absolute worktree and exact file list. Work only in that worktree.
Use native tools with absolute paths under the assigned worktree, including
for instructions. Skip the following MCP procedure. Stop on a working
directory override, mismatch, access denial or missing input.

For direct assignments, check lean-ctx availability and scope on entry and
every resume.
Use permitted lean-ctx tools first without per-call confirmation. Check
each argument, path and scan root against the assigned scope before use.
Reserve native reads for instructions, exact checks or a scoped fallback.
Explain any fallback before switching. Report tools used and gaps.
Use `ctx_tree` or `ctx_glob` for navigation and `ctx_compose` for unfamiliar code.
Locate definitions with `ctx_search`, trace callers with `ctx_callgraph`
and inspect relevant code with `ctx_read`. Verify exact source before edits.

Read tessera-code-quality and applicable references before editing. For
TypeScript use tessera-typescript and tessera-clean-code; for Effect add
tessera-effect. Use tessera-documentation for docs. Require exclusive
ownership and the controller’s confirmed regression result when applicable.
Change only assigned implementation paths. Return the diff summary,
rationale, risks and checks to run. Release ownership before any handoff.
