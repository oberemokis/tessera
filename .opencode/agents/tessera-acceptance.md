---
description: "Assess criterion evidence for one immutable implementation revision."
mode: subagent
model: claude-agent/opus#xhigh
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: "lean-ctx_ctx_read", resource: "*", effect: allow }
  - { action: "lean-ctx_ctx_search", resource: "*", effect: allow }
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
Use permitted lean-ctx tools first without per-call confirmation. Check
each argument, path and scan root against the assigned scope before use.
Reserve native reads for instructions, exact checks or a scoped fallback.
Explain any fallback before switching. Report tools used and gaps.
Use `ctx_tree` or `ctx_glob` only inside the supplied evidence set.
Locate criterion IDs with `ctx_search` and inspect entries with `ctx_read`.
Verify exact revision-bound inputs.

Read tessera-acceptance in assessment mode only. Map every acceptance ID to
the same revision, observation and evidence source. Return pass, fail,
inconclusive or not_run per criterion. Flag stale or missing dependencies. Do
not update reports or issue state.
