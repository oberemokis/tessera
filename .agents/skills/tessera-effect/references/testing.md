# Effect tests

Use it.effect for Effect programs, TestClock for Effect time and explicit synchronization for races. Use ordinary Vitest for pure code. Check outputs and typed failures, not just collaborator calls.

**Avoid:** Sleeping ten real seconds makes a timeout test slow and sensitive to scheduling.

```text
await new Promise(resolve => setTimeout(resolve, 10000));
```

**Prefer:**

```ts
import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

const boundedRead = Effect.never.pipe(Effect.timeout("10 seconds"));

it.effect("times out only after the full read budget", () =>
  Effect.gen(function* () {
    const fiber = yield* boundedRead.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust(9999);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect((yield* Fiber.join(fiber))._tag).toBe("TimeoutError");
  }),
);
```

**Check:** Remove the timeout or change its duration. The test must detect the regression.
