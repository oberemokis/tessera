---
description: "Implement the assigned production or documentation change as sole writer."
mode: subagent
model: openai/gpt-6.3-astra
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: "lean-ctx_ctx_read", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_search", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_callgraph", resource: "*", effect: ask }
  - { action: "glob", resource: "*", effect: allow }
  - { action: "read", resource: "*.md", effect: allow }
  - { action: "read", resource: "*.ts", effect: allow }
  - { action: "read", resource: "*.mjs", effect: allow }
  - { action: "read", resource: "*.json", effect: allow }
  - { action: "read", resource: "*.yaml", effect: allow }
  - { action: "read", resource: "*.sql", effect: allow }
  - { action: "read", resource: "bun.lock", effect: allow }
  - { action: "edit", resource: "*.ts", effect: ask }
  - { action: "edit", resource: "*.mjs", effect: ask }
  - { action: "edit", resource: "*.md", effect: ask }
  - { action: "edit", resource: "*.json", effect: ask }
  - { action: "edit", resource: "*.sql", effect: ask }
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
  - { action: "edit", resource: "docs/reports.json", effect: deny }
  - { action: "read", resource: ".opencode/handbook.md", effect: allow }
---

Read `.opencode/handbook.md` before work. Follow its worker contract and
AGENTS.md. Read only project skills by path from `.agents/skills/`.

On entry and every resume, check lean-ctx availability and scope.
Use lean-ctx first for each research question with one-time approval.
Reserve native reads for instructions, exact checks or a scoped fallback.
Explain any fallback before switching. Report tools used and gaps.
Locate definitions with `ctx_search`, trace callers with `ctx_callgraph`
and inspect relevant code with `ctx_read`. Verify exact source before edits.

Read tessera-code-quality and applicable references before editing. For
TypeScript use tessera-typescript and tessera-clean-code; for Effect add
tessera-effect. Use tessera-documentation for docs. Require exclusive
ownership and the controller’s confirmed regression result when applicable.
Change only assigned implementation paths. Return the diff summary,
rationale, risks and checks to run. Release ownership before any handoff.
