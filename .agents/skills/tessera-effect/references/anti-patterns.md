# Promise adapters and retries

Wrap a lazy Promise factory at the adapter boundary. Forward cancellation when supported. Classify expected failures and preserve safe context. Retry only classified transient failures within a budget and with an idempotency strategy.

**Avoid:** Passing an already running Promise to a retry loop observes the same failed request repeatedly.

```text
const pending = request(); const read = Effect.promise(() => pending);
```

**Prefer:**

```ts
import { Data, Effect } from "effect";

class ReadFailed extends Data.TaggedError("ReadFailed")<{ readonly code: string }> {}

/** Defers one read until execution and forwards local cancellation. */
export function readRemote(
  request: (signal: AbortSignal) => Promise<string>,
): Effect.Effect<string, ReadFailed> {
  return Effect.tryPromise({
    try: (signal) => request(signal),
    catch: (cause) => new ReadFailed({ code: cause instanceof TypeError ? "transport" : "unknown" }),
  });
}
```

**Check:** Constructing the Effect must not send a request. Count actual starts and verify abort propagation. A remote write still needs reconciliation.
