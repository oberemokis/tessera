import { createSecretKey, type KeyObject } from "node:crypto";
import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  ParentBasedSampler,
  type SpanExporter,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Clock, Context, Effect, Exit, Option, Redacted, type Tracer } from "effect";
import { delivery } from "./delivery.ts";
import {
  correlation,
  type Identity,
  measurements,
  type Operation,
  outcome,
  type Position,
} from "./signals.ts";

type Options = {
  readonly exporter: SpanExporter;
  readonly key: Redacted.Redacted<Uint8Array>;
  readonly sampleRate: number;
};

/** Observe one operation, from its committed input through the next observed state. */
export type Step = <A extends Position, E, R>(
  before: "start" | Position,
  work: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E, R>;

function providerFor(options: Options, transport: ReturnType<typeof delivery>) {
  const { sampleRate } = options;
  const enabled =
    Redacted.value(options.key).byteLength >= 32 && sampleRate >= 0 && sampleRate <= 1;
  const root = new TraceIdRatioBasedSampler(enabled ? sampleRate : 0);

  return new TracerProvider({
    resource: resourceFromAttributes({ "service.name": "tessera" }),
    sampler: new ParentBasedSampler({ root }),
    spanProcessors: [transport.processor],
    spanLimits: { eventCountLimit: 0, linkCountLimit: 0 },
  });
}

type Observer = {
  clock: Clock.Clock;
  tracer: Tracer.Tracer;
  metrics: ReturnType<typeof measurements>;
};

type OperationContext = {
  operation: Operation;
  attributes: Record<string, string | number>;
  parent?: Tracer.Span;
  before?: Position["progress"];
};

function begin({ tracer, clock }: Observer, context: OperationContext) {
  const startTime = clock.currentTimeNanosUnsafe();
  const started = clock.monotonicTimeNanosUnsafe();

  // Keep the bridge private: ambient SQL spans and user annotations are not exportable.
  const span = tracer.span({
    name: `tessera.${context.operation}`,
    parent: Option.fromUndefinedOr(context.parent),
    root: !context.parent,
    kind: "internal",
    sampled: true,
    links: [],
    annotations: Context.empty(),
    startTime,
  });

  for (const [name, value] of Object.entries(context.attributes)) {
    span.attribute(`tessera.${name}`, value);
  }

  return { span, startTime, started };
}

function finish(
  observer: Observer,
  context: OperationContext,
  { span, startTime, started }: ReturnType<typeof begin>,
  exit: Exit.Exit<Position, unknown>,
) {
  const elapsed = observer.clock.monotonicTimeNanosUnsafe() - started;
  const result = outcome(context.before, exit);
  observer.metrics.record(context.operation, result, Number(elapsed) / 1e6);

  span.attribute("tessera.outcome", result);

  // The bridge serializes failure causes. Never hand it a caller's actual exit.
  span.end(startTime + elapsed, result === "failed" ? Exit.fail("failed") : Exit.void);
}

function observe<A extends Position, E, R>(
  observer: Observer,
  context: OperationContext,
  work: (span: Tracer.Span) => Effect.Effect<A, E, R>,
) {
  return Effect.acquireUseRelease(
    Effect.sync(() => begin(observer, context)),
    ({ span }) => work(span),
    (active, exit) => Effect.sync(() => finish(observer, context, active, exit)),
  );
}

function observeStep(
  observer: Observer,
  parent: Tracer.Span,
  tags: ReturnType<typeof correlation>,
): Step {
  return (input, work) => {
    if (input === "start") {
      const start = { operation: "start", parent, attributes: tags.root } as const;

      return observe(observer, start, () => work);
    }

    // A worker can stop before it ever exports the root.
    const before = input.progress;
    const attributes = { ...tags.root, ...tags.step(before) };

    return observe(observer, { operation: "step", parent, before, attributes }, () => work);
  };
}

function observeRun(observer: Observer, key: KeyObject) {
  return function run<A extends Position, E, R>(
    identity: Identity,
    perform: (step: Step) => Effect.Effect<A, E, R>,
  ) {
    return Effect.suspend(() => {
      const tags = correlation(key, identity);
      const root = { operation: "run", attributes: tags.root } as const;

      return observe(observer, root, (parent) => perform(observeStep(observer, parent, tags)));
    });
  };
}

/** Own the exporter until scope exit. Transport failures only affect the diagnostic snapshot. */
export const openDiagnostics = Effect.fn(function* (options: Options) {
  const transport = delivery(options.exporter);
  const provider = yield* Effect.acquireRelease(
    Effect.sync(() => providerFor(options, transport)),
    (provider) => Effect.promise(() => provider.shutdown()),
  );

  const tracer = yield* OtelTracer.make.pipe(
    Effect.provideService(OtelTracer.OtelTracer, provider.getTracer("tessera.guided")),
  );
  const clock = yield* Clock.Clock;
  const metrics = measurements();
  const key = createSecretKey(Redacted.value(options.key));

  return {
    run: observeRun({ clock, tracer, metrics }, key),
    snapshot: () => ({ metrics: metrics.snapshot(), delivery: transport.snapshot() }),
  };
});
