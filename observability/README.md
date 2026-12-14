# Guided diagnostics

[openDiagnostics](diagnostics.ts) lets the host trace an authorized segment of
[guided execution](../guided.ts). Open it in an Effect scope, pass the validated
launch command to `run` and wrap each operation through its next committed state.
For example, at the composition root:

```js
import { Effect } from "effect";
import { startGuided } from "./guided.ts";
import { openDiagnostics } from "./observability/diagnostics.ts";

function tracedStart(host, input, exporter, key) {
  return Effect.scoped(
    Effect.gen(function* () {
      const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate: 1 });
      const run = yield* diagnostics.run(input.command, (step) =>
        step("start", startGuided(host, input)),
      );

      return { run, snapshot: diagnostics.snapshot };
    }),
  );
}
```

Use `step(current, work)` for later operations. `work` returns a run, so follow a
ticket-only advance with an authorized read. Keep all steps inside the callback
and join workers before closing the scope. [The integration tests](guided-traces.test.ts)
show approval, dispatch, retry and cancellation with PostgreSQL and OpenCode.

## Reading a trace

- Each `run` starts a fresh `tessera.run` root. `tessera.start` and `tessera.step`
  are its children. The private Effect tracer uses OpenTelemetry without installing
  a global provider or exporting ambient spans, events, links or error details.
- Every span carries project, task, run and execution pseudonyms. Steps add the
  input phase and, when available, attempt number, workspace lease and session
  pseudonyms. A `retry` marks review returning to `open` with a higher attempt.
  The workspace can stay the same while the session changes.
- Supply a redacted random key of at least 32 bytes. Hosts with the same key can
  join segments by project-scoped, domain-separated HMAC-SHA256 tags. Rotate the
  key to break these joins. Never export the key, paths, prompts or raw IDs.
- The root uses trace-ID ratio sampling (`0` off, `1` all); children inherit it.
  Out-of-range rates and short keys disable tracing. `snapshot()` still returns
  cumulative counts and duration sums in milliseconds, grouped only by operation
  (`run`, `start`, `step`) and outcome (`completed`, `retry`, `failed`, `cancelled`,
  `interrupted`), at most 15 series. `completed` means the operation returned
  normally; check the [journal](../state/README.md) for terminal success.

## Delivery and retention

Give the scope exclusive use of a nonblocking OpenTelemetry `SpanExporter`.
[Delivery](delivery.ts) keeps up to 128 finished spans waiting and one batch
of up to 128 in flight. Export, flush and shutdown run in a clean OpenTelemetry
context with tracing suppressed so the transport cannot inherit a caller's
trace headers or baggage. Delivery drops overflow and never retries a failed batch.
A missing acknowledgement after one second stops further exports for the scope.
Closing drains pending work, attempts optional flush, then shutdown, with one
second per batch or lifecycle call. Deadlines cannot cancel exporter-owned I/O.
Read `snapshot()` after close for lost spans and export, flush and shutdown
failure counts. Loss includes unconfirmed delivery.

Tessera writes no diagnostic files. Restrict collector access to authorized
operators and expire exported traces within seven days; the host must enforce
this at the sink. Neither sampling nor delivery controls the durable
[authorization audit](../docs/specs/security.json) or recovery.
