---
description: "Assess architecture and contract changes for a planned issue."
mode: subagent
model: claude-agent/opus
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: "lean-ctx_ctx_read", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_search", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_callgraph", resource: "*", effect: ask }
  - { action: "lean-ctx_ctx_compose", resource: "*", effect: ask }
  - { action: "glob", resource: "*", effect: allow }
  - { action: "read", resource: "*.md", effect: allow }
  - { action: "read", resource: "*.ts", effect: allow }
  - { action: "read", resource: "*.mjs", effect: allow }
  - { action: "read", resource: "*.json", effect: allow }
  - { action: "read", resource: "*.yaml", effect: allow }
  - { action: "read", resource: "*.sql", effect: allow }
  - { action: "read", resource: "bun.lock", effect: allow }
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

Follow the handbook's lean-ctx scope, one-time approval and fallback rules.
Use lean-ctx to map boundaries and trace dependencies back to source.

Read tessera-architecture and tessera-spec-driven-development. Trace
ownership, data and recovery across boundaries. Return the smallest viable
design, alternatives, affected contracts and unresolved decisions. Separate
proposals from approved requirements.
