# Concurrency and interruption

Parallelize independent work only. Bound concurrency by the narrowest resource. Name the parent that owns child fibers. Treat local interruption and confirmed remote cancellation as distinct outcomes.

**Avoid:** Unbounded Promise.all over every workspace can exhaust the connection pool and continue after cancellation.

```text
await Promise.all(ids.map(read));
```

**Prefer:**

```ts
import { Effect } from "effect";

/** Shares the two available read slots across independent snapshots. */
export function readAll<E, R>(
  ids: readonly string[],
  read: (id: string) => Effect.Effect<number, E, R>,
): Effect.Effect<number[], E, R> {
  return Effect.forEach(ids, (id) => read(id), { concurrency: 2 });
}
```

**Check:** Hold two reads open, verify no third starts and interrupt the parent. Confirm local releases separately from remote state.
