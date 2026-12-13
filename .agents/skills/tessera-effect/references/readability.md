# Linear control flow

Give a multi-step operation a stable name with Effect.fn. Read the happy path in order. Extract named domain decisions, not one wrapper per line. Keep external data out of span names.

**Avoid:** A nested conditional inside flatMap hides that missing confirmation forbids dispatch.

```text
return reconcile.pipe(Effect.flatMap(state => state === "unknown" ? Effect.void : dispatch));
```

**Prefer:**

```ts
import { Effect } from "effect";

/** Dispatches only when reconciliation rules out a previous start. */
export const resume = Effect.fn("run.resume")(function* (
  reconcile: Effect.Effect<"not-started" | "already-started" | "unknown">,
  dispatch: Effect.Effect<void>,
) {
  const prior = yield* reconcile;

  // A lost reply can hide a completed operation.
  if (prior === "unknown") return "pending" as const;
  if (prior === "already-started") return "already-started" as const;

  yield* dispatch;
  return "dispatched" as const;
});
```

**Check:** Read just the operation: the guard, reason and final action should be visible. Check that blocked work never starts.
