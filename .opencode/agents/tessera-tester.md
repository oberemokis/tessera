---
description: "Design regressions and write assigned test files as sole writer."
mode: subagent
model: openai/gpt-6.2-sol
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
  - { action: "edit", resource: "*.test.ts", effect: ask }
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

Follow the handbook's lean-ctx scope, one-time approval and fallback rules.
Use lean-ctx to trace entry points and find nearby regression fixtures.

Read tessera-code-quality, tessera-testing and tessera-coverage. Apply
tessera-tdd for behavior changes and tessera-integration-testing for service
boundaries. Use the repository TypeScript and Effect rules. In design-only
mode return cases without edits. For an exclusive test assignment change only
assigned test files. Report the expected failure, focused command, expected
observations and cleanup. Release ownership before implementation.
