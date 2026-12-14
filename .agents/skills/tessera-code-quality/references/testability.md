# Testability

Status: Approved

**Rule.** Put assertions in a named function next to the test. Name it
after the expected behavior and pass the observed results and expected
values explicitly. Keep setup and the action visible in the scenario.
The assertion function checks outcomes without performing the action.

**Example.** The [replay scenario](../../../../local-api.test.ts#L1605-L1611)
keeps the restart visible:

```ts
const prior = await run(runToCancellation);

await reconnect();

await run(verifyReplay(prior));
```

[`verifyReplay`](../../../../local-api.test.ts#L318-L337) currently sends
requests and checks their results far from the test. Separate the requests
from the assertions. After collecting the replies and persisted counts,
call `expectSuccessfulReplay(replay, prior, counts)` beside the test.

Keep the HTTP status, original receipts and all persisted counts in the
checks: one execution, five receipts, five steps and one intent.

**Contrast.** Inline `expect` calls scatter the definition of a successful
replay among the requests. Moving both into a distant `verifyReplay`
function still hides which actions the test performs.

**Check.** Would the test fail if a retry returned the right receipt but
started a second execution? A spy on a helper alone cannot establish that.
