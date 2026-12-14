import { randomBytes } from "node:crypto";
import { it } from "@effect/vitest";
import {
  context,
  createTraceState,
  defaultTextMapSetter,
  propagation,
  ROOT_CONTEXT,
  trace,
} from "@opentelemetry/api";
import {
  isTracingSuppressed,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { TracerProvider, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import { Cause, Effect, Exit, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { delivery } from "./delivery.ts";
import { openDiagnostics } from "./diagnostics.ts";
import { asyncContext, collector, publicFields } from "./trace-fixture.ts";

const marker = "private-prompt-never-export";
const key = Redacted.make(randomBytes(32));
const identity = { projectId: marker, runId: marker, taskId: marker, executionId: marker };
const waiting = { progress: { _tag: "waiting" } } as const;

it.effect("isolate private annotations, nested spans and the original failure", () =>
  Effect.gen(function* () {
    const { exporter, spans } = collector();
    const error = Error(marker);
    const work = Effect.fail(error).pipe(Effect.withSpan(marker, { attributes: { marker } }));

    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate: 1 });

        return yield* Effect.result(
          diagnostics
            .run(identity, (step) => step("start", work))
            .pipe(Effect.annotateSpans({ payload: marker })),
        );
      }),
    );

    expect(result._tag === "Failure" && result.failure).toBe(error);
    expect(spans.map((span) => span.name)).toEqual(["tessera.start", "tessera.run"]);
    expect(spans.every((span) => span.status.code === 2 && !span.events.length)).toBe(true);
    expect(JSON.stringify(spans.map(publicFields))).not.toContain(marker);
  }),
);

it.effect("end interrupted work without replacing the interrupt with a domain failure", () =>
  Effect.gen(function* () {
    const { exporter, spans } = collector();

    const result = yield* Effect.exit(
      Effect.scoped(
        Effect.gen(function* () {
          const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate: 1 });

          return yield* diagnostics.run(identity, () => Effect.interrupt);
        }),
      ),
    );

    expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
    expect(spans.map((span) => span.attributes["tessera.outcome"])).toEqual(["interrupted"]);
  }),
);

it.effect("measure the Effect lifetime in milliseconds and preserve the original result", () =>
  Effect.gen(function* () {
    const { exporter, spans } = collector();

    const metrics = yield* Effect.scoped(
      Effect.gen(function* () {
        const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate: 1 });
        const work = TestClock.adjust(175).pipe(Effect.as(waiting));
        const value = yield* diagnostics.run(identity, () => work);

        expect(value).toBe(waiting);

        return diagnostics.snapshot().metrics;
      }),
    );

    expect(metrics).toEqual([
      { operation: "run", outcome: "completed", count: 1, durationMs: 175 },
    ]);
    expect(spans[0]?.duration).toEqual([0, 175_000_000]);
  }),
);

test("drop overflow without displacing earlier spans or retrying them", async () => {
  const { exporter, spans } = collector();
  const transport = delivery(exporter);
  const provider = new TracerProvider({ spanProcessors: [transport.processor] });
  const tracer = provider.getTracer("burst");

  try {
    for (let index = 0; index < 300; index++) tracer.startSpan(String(index)).end();
  } finally {
    await provider.shutdown();
  }

  expect(spans.map((span) => span.name)).toEqual(Array.from({ length: 128 }, (_, i) => String(i)));
  expect(transport.snapshot().lostSpans).toBe(172);
});

test("disable trace export on invalid sampling settings or a short key", async () => {
  for (const settings of [
    { sampleRate: 1.5, key },
    { sampleRate: 1, key: Redacted.make(randomBytes(8)) },
  ]) {
    const { exporter, spans } = collector();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const diagnostics = yield* openDiagnostics({ exporter, ...settings });
          const result = yield* diagnostics.run(identity, (step) =>
            step("start", Effect.succeed(waiting)),
          );

          expect(result).toBe(waiting);
        }),
      ),
    );

    expect(spans).toEqual([]);
  }
});

async function exercise(exporter: SpanExporter, count = 1) {
  const snapshot = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate: 1 });

        for (let index = 0; index < count; index++) {
          const next = { ...identity, taskId: String(index) };
          const result = yield* diagnostics.run(next, () => Effect.succeed(waiting));

          expect(result).toBe(waiting);
        }

        return diagnostics.snapshot;
      }),
    ),
  );

  return snapshot();
}

function callerContext() {
  const caller = trace.setSpanContext(ROOT_CONTEXT, {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    traceFlags: 1,
    traceState: createTraceState(`caller=${marker}`),
  });
  const baggage = propagation.createBaggage({ prompt: { value: marker } });

  return propagation.setBaggage(caller, baggage);
}

function transportContext() {
  const active = context.active();
  const headers: Record<string, string> = {};

  new W3CTraceContextPropagator().inject(active, headers, defaultTextMapSetter);
  new W3CBaggagePropagator().inject(active, headers, defaultTextMapSetter);

  return {
    headers,
    parent: trace.getSpanContext(active),
    baggage: propagation.getBaggage(active),
    suppressed: isTracingSuppressed(active),
  };
}

test("isolate export, flush and shutdown from caller trace headers and baggage", async () => {
  const observed: ReturnType<typeof transportContext>[] = [];
  const exporter: SpanExporter = {
    export(_, done) {
      setImmediate(() => {
        observed.push(transportContext());
        done({ code: 0 });
      });
    },
    async forceFlush() {
      observed.push(transportContext());
    },
    async shutdown() {
      observed.push(transportContext());
    },
  };

  expect(context.setGlobalContextManager(asyncContext())).toBe(true);
  try {
    await context.with(callerContext(), async () => {
      const caller = transportContext();
      expect(caller.headers).toMatchObject({
        traceparent: expect.any(String),
        tracestate: `caller=${marker}`,
        baggage: `prompt=${marker}`,
      });

      await exercise(exporter);

      expect(transportContext()).toEqual(caller);
    });
  } finally {
    context.disable();
  }

  expect(observed).toEqual(
    Array(3).fill({
      headers: {},
      parent: undefined,
      baggage: undefined,
      suppressed: true,
    }),
  );
});

test("flush pending spans before shutting down the exporter", async () => {
  const pending: ReadableSpan[] = [];
  const delivered: ReadableSpan[] = [];
  let stopped = false;

  await exercise({
    export(batch, done) {
      setImmediate(() => {
        pending.push(...batch);
        done({ code: 0 });
      });
    },
    async forceFlush() {
      delivered.push(...pending);
    },
    async shutdown() {
      stopped = true;
      pending.length = 0;
    },
  });

  expect(stopped).toBe(true);
  expect(delivered.map((span) => span.name)).toEqual(["tessera.run"]);
  expect(pending).toEqual([]);
});

test("bound a stalled delivery and keep metric cardinality independent of task count", async () => {
  const { metrics, delivery } = await exercise(
    {
      export() {},
      async shutdown() {},
    },
    300,
  );

  expect(delivery.lostSpans).toBe(300);
  expect(delivery.exportFailures).toBe(1);
  expect(metrics).toEqual([
    { operation: "run", outcome: "completed", count: 300, durationMs: expect.any(Number) },
  ]);
});

test("contain exporter exceptions and attempt shutdown even after a flush failure", async () => {
  const { delivery } = await exercise({
    export() {
      throw Error(marker);
    },
    async forceFlush() {
      throw Error(marker);
    },
    async shutdown() {
      throw Error(marker);
    },
  });

  expect(delivery).toEqual({
    lostSpans: 1,
    exportFailures: 1,
    flushFailures: 1,
    shutdownFailures: 1,
  });
});

test("correlate a resumed execution across client traces only under the same key", async () => {
  const { exporter, spans } = collector();

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate: 1 });

        yield* diagnostics.run(identity, () => Effect.succeed(waiting));
        yield* diagnostics.run(identity, () => Effect.succeed(waiting));
      }),
    ),
  );

  const rotated = collector();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const diagnostics = yield* openDiagnostics({
          exporter: rotated.exporter,
          key: Redacted.make(randomBytes(32)),
          sampleRate: 1,
        });

        yield* diagnostics.run(identity, () => Effect.succeed(waiting));
      }),
    ),
  );

  const ids = spans.map((span) => span.attributes["tessera.execution"]);
  expect(ids[0]).toMatch(/^[a-f0-9]{64}$/u);
  expect(ids[1]).toBe(ids[0]);
  expect(spans[0]?.attributes["tessera.task"]).not.toBe(ids[0]);
  expect(new Set(spans.map((span) => span.spanContext().traceId)).size).toBe(2);
  expect(rotated.spans[0]?.attributes["tessera.execution"]).not.toBe(ids[0]);
});
