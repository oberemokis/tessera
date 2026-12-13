# Short notes that earn their place

Write the contract a caller needs and the reason a maintainer might miss.
These are partial examples, not implementations of the product API.

Avoid narrating the syntax:

```ts
// Check permission.
yield* authorize(actor, runId);
// Look up the receipt.
const receipt = yield* receipts.find(runId, requestId);
```

Keep the ordering constraint visible:

```ts
// Even a cached receipt can disclose a private run.
yield* authorize(actor, runId);
const receipt = yield* receipts.find(runId, requestId);
```

Give the public operation a short contract:

```ts
/** Returns the original receipt on retry; rejects a changed payload. */
submit(command: Command): Effect.Effect<Receipt, Conflict | Denied>;
```

Before adding another line, try renaming the variable or extracting a pure
predicate. If the explanation needs a timeline, link the recovery design.
Never claim an invariant the implementation does not enforce.
