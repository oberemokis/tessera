# Agents

Planned home of product agent roles and execution profiles.

## Responsibilities

- Define each role's purpose, capabilities and expected output.
- Provide role instructions and execution configuration.
- Apply the resolved [reply length](../docs/specs/configuration.json) to
  user-facing instructions without shortening evidence or handoffs.
- Describe the tools and permissions a role requires.
- Make role profiles available for selection and validation.

## Collaboration

[Orchestration](../orchestration/README.md) selects profiles,
[policies](../policies/README.md) checks their permissions, and
[runtime](../runtime/README.md) applies supported settings when executing work.

## Skill selection

[discoverSkills](skills.ts) indexes approved, immutable text snapshots by
source and immediate directory. `project` plus `review/SKILL.md` gives
`project:skill/review`. The caller verifies roots and symlinks. Keep ordinary
Markdown (including front matter) intact. A sibling `skill.jsonc` can specify:

```json
{
  "activation": "automatic",
  "roles": ["correctness"],
  "majors": { "effect": 4 },
  "dependencies": ["project:skill/protocol"],
  "versions": { "project:skill/protocol": "2" },
  "references": { "correctness": ["references/races.md"] }
}
```

[selectSkills](selection.ts) takes packs of qualified IDs, not search-order
overrides. Required entries must match. Automatic entries filter by stage,
role, harness, task, path segment prefix, import and installed major.
Recommended and on-demand (default) entries await a request. Manual entries
require explicit manual selection even as dependencies. Disabled entries
cannot satisfy requirements. Dependencies precede consumers (128 levels
maximum). `versions` pins exact dependency versions; `options` declares
mandatory string constraints shared across selected skills. Conflicting
options, `conflicts`, missing tools and cycles block the stage.

Supply already injected native bodies by qualified ID, not merely discovered
names. Unselected or mismatching native content blocks composition. Count
each body once, including native text, plus selected Markdown references and
two UTF-8 bytes between parts. A budget failure yields no partial prompt.
Decisions explain selection or exclusion separately from the instruction
budget. Tools are prerequisites, never grants. Scripts are neither loaded
as references nor executed. Native injection is an adapter input, not a
claim that a particular runtime exposes its loaded bodies.
