# Execution and types

Read Effect.Effect<A, E, R> as value, expected failure and required services. Building an Effect does not run it. Return it, compose it or yield it. Run once at an outer boundary.

**Avoid:** Calling save() and returning success from a generator silently discards the write.

```text
save(); return "saved";
```

**Prefer:**

```ts
import { Effect } from "effect";

/** Issues a receipt only after persistence succeeds. */
export function confirm<E, R>(save: Effect.Effect<void, E, R>): Effect.Effect<"saved", E, R> {
  return save.pipe(Effect.as("saved" as const));
}
```

**Check:** Inject a failed save. There must be no successful receipt.
