# Resource lifetime

Register release with acquisition. Scope use to the interval in which the resource is valid. Never expose a handle after its scope ends. Define how cleanup failures are surfaced rather than ignoring them.

**Avoid:** Closing a subscription only after success leaks it on interruption.

```text
const value = yield* handle.next; yield* handle.close;
```

**Prefer:**

```ts
import { Effect } from "effect";

type Subscription = {
  readonly next: Effect.Effect<string>;
  readonly close: Effect.Effect<void>;
};

/** Closes the subscription even if the caller stops waiting. */
export function first(open: Effect.Effect<Subscription>): Effect.Effect<string> {
  return Effect.scoped(
    Effect.gen(function* () {
      const subscription = yield* Effect.acquireRelease(open, (handle) => handle.close);
      return yield* subscription.next;
    }),
  );
}
```

**Check:** Interrupt a blocked read after acquisition. Verify exactly one close and no handle escape.
