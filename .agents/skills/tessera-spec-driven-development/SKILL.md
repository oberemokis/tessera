---
name: tessera-spec-driven-development
description: "Translate a Tessera requirement into traceable specification changes, behavior and acceptance evidence."
---

# Spec driven development

Locate the document by stable ID in docs/specs/manifest.json. Cite its JSON Pointer, separate requirements from proposed details and flag conflicts before coding.

Map each change to an owning module, one positive example, one failure and a recovery case where relevant. Keep runtime status outside the source specification. Treat the JSONB index as derived.

## Verify

Trace each accepted requirement to evidence or an explicit gap. Validate document IDs, links and example references. A proposal remains provisional until decided.

## Example

For platform.progress /design/commands, test identical retries and changed input separately. Do not treat illustrative state names as a published API.
