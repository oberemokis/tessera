# Tracing and logs

Use stable names for operations. Attach only approved metadata, avoid full payloads and keep IDs out of metric labels. Follow the actual Effect lifetime. Audit records are separate.

**Avoid:** Logging an entire command on failure can expose prompts and credentials.

```text
yield* Effect.logError("Save failed", command);
```

**Prefer:**

```ts
import { Effect } from "effect";

/** Traces execution without serializing the underlying command. */
export function traceSave<A, E, R>(save: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return save.pipe(Effect.withSpan("journal.save"));
}
```

**Check:** Inspect exported spans on success and failure. Check names, timing, redaction and exporter shutdown.
