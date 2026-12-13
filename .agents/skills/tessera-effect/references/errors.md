# Typed failures

Use tagged failures for expected outcomes. Recover only the tags for which a fallback is valid. Keep defects, interruption and unknown outcomes distinct. Preserve safe diagnostic context.

**Avoid:** Catching every lookup error as absence can start a duplicate run during a database outage.

```text
read.pipe(Effect.catch(() => Effect.succeed(0)))
```

**Prefer:**

```ts
import { Data, Effect } from "effect";

class Missing extends Data.TaggedError("Missing")<{}> {}
class Offline extends Data.TaggedError("Offline")<{}> {}

/** Starts from zero only when no cursor was ever stored. */
export function initialCursor(
  read: Effect.Effect<number, Missing | Offline>,
): Effect.Effect<number, Offline> {
  return read.pipe(Effect.catchTag("Missing", () => Effect.succeed(0)));
}
```

**Check:** A missing entry may return a default. An unavailable store must still fail with its original tag.
