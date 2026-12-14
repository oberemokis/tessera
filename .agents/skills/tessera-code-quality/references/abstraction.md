# Abstraction

Status: Approved

**Rule.** Extract a shared control flow when the same sequence of steps
serves several scenarios. Pass the behavior that varies as named functions.
Each scenario owns its decisions. The shared function must not branch on
scenario names or accept mode flags to select a policy.

**Example.** Two workflow loops use an unchanged cursor differently.

[`registerGuided`](../../../../guided.ts#L390-L420) stops:

```ts
if (next.cursor === current.cursor) return;
```

[`registerHarness`](../../../../harness.ts#L178-L221) can wait and resume:

```ts
if (next.waiting) await DBOS.sleep(1000);
else if (next.ticket.cursor === current.cursor) return;
```

**Apply the rule.** Extract `runWorkflow` for the common loop. Each workflow
supplies two [named functions](decomposition.md#higher-order-functions):

- `executeStep` advances the current ticket and handles scenario-specific
  failures.
- `decideNextStep` compares the current ticket with the result and chooses
  whether to stop, continue immediately or wait before continuing.

The loop carries the next ticket forward and performs any requested durable
wait. Keep workflow registration, step order and retry behavior intact.

**Contrast.** A `runWorkflow` that checks an `isHarness` flag would need
to change whenever a new workflow introduced a different stopping rule.

**Check.** With an unchanged cursor, guided stops. Harness waits one second
and resumes during `observe` or `draining`; otherwise it stops. Verify the
[child expiry scenario](../../../../harness.test.ts#L796-L815) still wakes
without another caller.
