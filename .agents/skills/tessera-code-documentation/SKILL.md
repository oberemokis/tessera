---
name: tessera-code-documentation
description: "Document TypeScript APIs, Effect services and non-obvious lines or review comment quality. Excludes product specifications."
---

# Code documentation

Start with clear names. Give public operations, services and contracts short English JSDoc stating the promise, important failure or ownership constraint. Document units, cancellation or retry behavior only when material.

Put one short line directly above a meaningful block or surprising statement. Explain why, a risk or an invariant. Normally one line, two when necessary. Skip obvious assignments, syntax narration and section banners.

## Verify

Check every claim against behavior and tests. Remove obsolete comments in the same edit. Move rationale and long examples to the owning document. See [examples](references/comments.md).

## Example

A reader should see why an authorization check precedes a cached lookup without reading a design essay.
