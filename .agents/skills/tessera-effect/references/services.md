# Service contracts

Define a small capability in its owning module. Make requirements visible at the operation boundary. Use unique service keys and avoid returning adapter-specific values.

**Avoid:** Importing a database singleton from a pure transition binds replay to live I/O.

```text
const cursor = (id: string) => globalDatabase.sequence(id);
```

**Prefer:**

```ts
import { Context, Effect } from "effect";

/** Reads the last committed sequence, not a notification counter. */
export class Journal extends Context.Service<Journal, {
  readonly sequence: (runId: string) => Effect.Effect<number>;
}>()("tessera/Journal") {}

/** Returns the persisted replay cursor for a run. */
export function cursor(runId: string): Effect.Effect<number, never, Journal> {
  return Effect.gen(function* () {
    const journal = yield* Journal;
    return yield* journal.sequence(runId);
  });
}
```

**Check:** Provide a deterministic service in a test. Check that the operation requires no database after substitution.
