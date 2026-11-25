# lean-ctx workflow

Use these conventions when lean-ctx tools are available in the current host.
Check the actual tool names and the active project first. This document does
not assert that lean-ctx is installed or that a specific version applies.

## Choose the tool by intent

| Intent | Preferred tool when available |
| --- | --- |
| Understand an unfamiliar area | `ctx_compose(task=...)` first |
| Read a known range or outline | `ctx_read` with a range, `map` or `signatures` |
| Find text or symbols | `ctx_search` with the appropriate action |
| Inspect directories and files | `ctx_tree` or `ctx_glob` |
| Trace callers or callees | `ctx_callgraph` |
| Run checks and inspect command output | `ctx_shell` within host permissions |

If a tool is deferred, use the host's discovery mechanism or `ctx_call`. If
output is compressed or archived, recover the exact section (`ctx_expand`)
before editing or claiming evidence; read check verdicts from the exact output.

Edit files with the host's native editing tool, not `ctx_patch` and not shell
redirection: the user reviews edits as rendered diffs. Read the exact source
before editing and preserve concurrent changes. A denied lean-ctx operation
grants no extra permission. Without lean-ctx, use the host's read tools, `rg`
for search and its supported command runner. Do not install tooling or change
host configuration to satisfy this guide.

## Keep work and reports focused

Prefer the smallest complete solution: skip speculative work, reuse project
code, then Effect and the standard library, then an installed dependency, then
a minimal new implementation. Give concise evidence with the result and its
limits. A tool invocation does not prove the underlying claim.

## Memory

Durable facts about this repository live in `.agents/memory/` (see
`AGENTS.md`), not in lean-ctx knowledge or a host's private memory.
