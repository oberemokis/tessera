# Pipelines and generators

Use pipe for a short transformation or cross-cutting policy. Use a generator when later operations depend on earlier values. Keep pure calculations ordinary functions.

**Avoid:** Nesting generators and wrapping every arithmetic expression in Effect.succeed hides a simple projection.

```text
read.pipe(Effect.flatMap(s => Effect.succeed(s.total - s.completed)))
```

**Prefer:**

```ts
import { Effect } from "effect";

type Snapshot = { readonly completed: number; readonly total: number };

const remaining = ({ completed, total }: Snapshot) => total - completed;

/** Projects a validated snapshot without repeating the read. */
export function backlog<E, R>(read: Effect.Effect<Snapshot, E, R>): Effect.Effect<number, E, R> {
  return read.pipe(Effect.map(remaining));
}
```

**Check:** Check that the mapping preserves the original error and service requirements.
