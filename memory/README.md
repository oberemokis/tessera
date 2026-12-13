# Memory

Planned home of reusable knowledge and context shared across task sessions.

## Responsibilities

- Store useful findings, summaries and references with their provenance.
- Retrieve relevant knowledge for a task or stage.
- Retrieve [repository context](../docs/specs/context.json) through lean-ctx
  or an authorized alternative with sufficient coverage.
- Assemble bounded cross-session context for agent input.
- Track scope and freshness so outdated knowledge can be revised or excluded.

## Collaboration

[Orchestration](../orchestration/README.md) requests context for execution,
while [state](../state/README.md) remains responsible for authoritative task
status. OpenCode manages context inside its own sessions.

For [project MCP research](../docs/mcp.md), agents retrieve source material
through OpenCode; memory assembles the accepted findings into context with
provenance and freshness rules.

## Exact specification reads

[openSpecifications](specifications.ts) accepts a trusted snapshot of JSON
text keyed by canonical paths relative to one specification root. The
workspace owner confines paths and pins the project, workspace and revision.
Only manifest entries participate. For example, `manifest.json` can contain:

```json
{
  "schemaVersion": 1,
  "documents": [{ "id": "REQ-1", "path": "requirements/resume.json" }]
}
```

The file at `requirements/resume.json` could be:

```json
{
  "schemaVersion": 2,
  "id": "REQ-1",
  "kind": "requirement",
  "title": "Resume",
  "summary": "Reconcile interrupted work.",
  "status": "accepted",
  "relations": [],
  "acceptanceCriteria": [{ "id": "REQ-1.AC-1", "description": "Reconcile first." }]
}
```

Documents share a strict envelope with a project-defined kind and optional
JSON `data`. Version 1 upgrades in memory to version 2 with an empty summary
when absent. Queries see this normalized view. Document and criterion IDs
are globally unique within the snapshot. Relations name a manifest target
and optionally a pointer into it. Validate the entire graph before serving
reads. Reject duplicate JSON keys and nesting beyond 128 containers.

Keep construction diagnostics private. Pass a live authorization callback
bound to the caller and snapshot. A grant covers the whole requested subtree,
including any reference IDs it contains. The reader returns a detached copy;
a missing or denied document returns `Unavailable`. Use exact case-sensitive
IDs and plain RFC 6901 strings, e.g. `read("REQ-1", "/acceptanceCriteria/0/description")`.
The empty pointer selects the root. URI fragments are not accepted.
