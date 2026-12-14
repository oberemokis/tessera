# Correctness

Status: Approved

**Rule.** Make the expected result, possible failures and forbidden side
effects explicit for every operation. A reader must be able to identify
them from the operation and its contract without consulting the tests.
Preserve the order of steps when it affects any of these guarantees.

**Example.** In [`perform`](../../../../state/postgres-commands.ts#L181-L199)
the caller can lose access while waiting for the request lock. Check access
after acquiring it. An authorized retry of an identical successful command
returns the stored receipt without executing the command again. If replay
is denied, return neither the receipt nor a conflict that reveals the
previous request:

```ts
// Even a conflict reveals a prior operation. First authorize the original action and target.
if (!(yield* command.replay(prior))) return undefined;
if (prior.source === "journal" || !prior.identical) return { conflict: "request" } as const;
```

**Contrast.** Returning a conflict first discloses a previous request even
when the caller can no longer see it.

**Check.** Compare [revoked access](../../../../local-api.test.ts#L1636-L1642)
with [authorized replay](../../../../local-api.test.ts#L1605-L1611). In
[`verifyJournalConflict`](../../../../local-api.test.ts#L1174-L1202), the
same request reveals a conflict only after access is restored. The execution
count stays at one.
