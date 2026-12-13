# Layer ownership

Build adapters at the composition boundary. Use Layer.succeed for a ready value and Layer.effect for effectful acquisition. Keep resource lifetime with the owning scope. Reuse shared layers intentionally.

**Avoid:** Constructing a managed runtime per request duplicates pools and makes shutdown hard to reason about.

```text
const handle = () => ManagedRuntime.make(poolLayer);
```

**Prefer:**

```ts
import { Context, Effect, Layer } from "effect";

class Limits extends Context.Service<Limits, { readonly parallelism: number }>()("tessera/Limits") {}

const local = Layer.succeed(Limits, { parallelism: 2 });
const readLimit = Effect.gen(function* () {
  const limits = yield* Limits;
  return limits.parallelism;
});

/** Supplies a fixed limit at the local entry point. */
export const localLimit: Effect.Effect<number> = readLimit.pipe(Effect.provide(local));
```

**Check:** Count resource acquisitions for shared consumers and releases at shutdown. Check that unprovided dependencies stay visible.
