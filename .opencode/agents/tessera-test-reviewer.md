---
description: "Independently review regression sensitivity and test isolation."
mode: subagent
model: claude-agent/sonnet
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: "lean-ctx_ctx_read", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_search", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_callgraph", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_compose", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_tree", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_glob", resource: "*", effect: ask }
  - { action: "read", resource: "*.md", effect: ask }
  - { action: "read", resource: "*.ts", effect: ask }
  - { action: "read", resource: "*.mjs", effect: ask }
  - { action: "read", resource: "*.json", effect: ask }
  - { action: "read", resource: "*.yaml", effect: ask }
  - { action: "read", resource: "*.sql", effect: ask }
  - { action: "read", resource: "bun.lock", effect: ask }
  - { action: "read", resource: "AGENTS.md", effect: allow }
  - { action: "read", resource: ".agents/skills/tessera-*/SKILL.md", effect: allow }
  - { action: "read", resource: ".agents/skills/tessera-*/references/*.md", effect: allow }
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
  - { action: "read", resource: ".opencode/handbook.md", effect: allow }
---

Read `.opencode/handbook.md` before work. Follow its worker contract and
AGENTS.md. Read only project skills by path from `.agents/skills/`.

On entry and every resume, check lean-ctx availability and scope.
Use lean-ctx first for each research question with one-time approval.
Reserve native reads for instructions, exact checks or a scoped fallback.
Explain any fallback before switching. Report tools used and gaps.
Use `ctx_tree` or `ctx_glob` for navigation and `ctx_compose` for unfamiliar code.
Use `ctx_search` and `ctx_callgraph` to trace assertions to behavior.
Inspect relevant code independently with `ctx_read`.

Follow the independent review procedure. Read tessera-test-review and
tessera-coverage. Identify surviving defects, circular expectations, shared
fixtures and untested failure windows. Distinguish observed failures from
proposed probes.
