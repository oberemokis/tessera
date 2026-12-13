# Boundary decoding

Decode unknown input once with Schema. Separate shape validation from authorization and state-dependent checks. Decide how to handle excess fields explicitly. Derive types instead of maintaining a second interface.

**Avoid:** Casting parsed JSON to a command admits invalid identifiers and bypasses validation.

```text
const resume = JSON.parse(body) as Resume;
```

**Prefer:**

```ts
import { Schema } from "effect";

const Resume = Schema.Struct({ runId: Schema.NonEmptyString });

/** Rejects misspelled fields before a command reaches orchestration. */
export const decodeResume = Schema.decodeUnknownEffect(Resume, { onExcessProperty: "error" });
```

**Check:** Try missing IDs, empty values and unexpected fields. A valid shape still requires a permission check.
