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

/** Supply a span exporter, a redacted correlation key, and a sampling rate. */
type Options = {
  /** Supply the span exporter that diagnostics manage until scope exit. */
  readonly exporter: SpanExporter;

  /** Supply a redacted correlation key; keys under 32 bytes disable sampling. */
  readonly key: Redacted.Redacted<Uint8Array>;

  /** Supply a root sampling rate from zero through one, inclusive. */
  readonly sampleRate: number;
};

/** Observe one operation, from its committed input through the next observed state. */
export type Step = <A extends Position, E, R>(
  before:
    /** Use the start tag for the initial operation without prior progress. */
    | "start"
    /** Supply the committed position whose progress precedes the next step. */
    | Position,
  work: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E, R>;

/** Build a tracing provider without events or links; invalid settings disable root sampling. */
function providerFor(options: Options, transport: ReturnType<typeof delivery>) {
  const { sampleRate } = options;

  /** Reject undersized keys and invalid sampling probabilities before creating the sampler. */
  function canSampleDiagnostics() {
    return Redacted.value(options.key).byteLength >= 32 && sampleRate >= 0 && sampleRate <= 1;
  }

  const enabled = canSampleDiagnostics();

  const root = new TraceIdRatioBasedSampler(enabled ? sampleRate : 0);

  return new TracerProvider({
    resource: resourceFromAttributes({
      "service.name": "tessera",
    }),
    sampler: new ParentBasedSampler({
      root,
    }),
    spanProcessors: [transport.processor],

    // Events can carry error details and links can expose ambient spans, so keep neither.
    spanLimits: {
      eventCountLimit: 0,
      linkCountLimit: 0,
    },
  });
}

/** Supply a clock, tracer, and metrics recorder for observing operations. */
type Observer = {
  /** Supply a clock for span timestamps and monotonic elapsed time. */
  clock: Clock.Clock;

  /** Supply the tracer that creates internal operation spans. */
  tracer: Tracer.Tracer;

  /** Supply the recorder for operation outcomes and durations in milliseconds. */
  metrics: ReturnType<typeof measurements>;
};

/** Supply an operation and attributes, optionally including a parent span and prior progress. */
type OperationContext = {
  /** Identify the run, start, or step that diagnostics observe. */
  operation: Operation;

  /** Supply named text or numeric attributes for the operation span. */
  attributes: Record<
    string,
    /** Supply text as the value of a span attribute. */
    | string
    /** Supply a number as the value of a span attribute. */
    | number
  >;

  /** Supply a parent span or omit it to start a root span. */
  parent?: Tracer.Span;

  /** Optionally supply prior progress to help determine the operation's outcome. */
  before?: Position["progress"];
};

/**
 * Open an internal span that inherits nothing from the ambient Effect context.
 * @param tracer Private tracer that exports only diagnostic spans.
 * @param context Operation to name and its parent span, if any.
 * @param startTime Wall-clock start in nanoseconds since the Unix epoch.
 * @returns The open span, without Tessera attributes.
 */
function openIsolatedSpan(tracer: Tracer.Tracer, context: OperationContext, startTime: bigint) {
  // Keep the bridge private: ambient SQL spans and user annotations are not exportable.
  return tracer.span({
    name: `tessera.${context.operation}`,
    parent: Option.fromUndefinedOr(context.parent),
    root: !context.parent,
    kind: "internal",
    sampled: true,
    links: [],
    annotations: Context.empty(),
    startTime,
  });
}

/** Start a span with the operation's attributes and capture its wall-clock and monotonic start. */
function begin({ tracer, clock }: Observer, context: OperationContext) {
  const startTime = clock.currentTimeNanosUnsafe();

  // The wall clock may be corrected during the work, so elapsed time needs its own start.
  const monotonicStart = clock.monotonicTimeNanosUnsafe();

  const span = openIsolatedSpan(tracer, context, startTime);

  for (const [name, value] of Object.entries(context.attributes)) {
    span.attribute(`tessera.${name}`, value);
  }

  return {
    span,
    startTime,
    monotonicStart,
  };
}

/**
 * Convert a duration for the metrics recorder.
 * @param nanos Elapsed time in nanoseconds.
 * @returns The same duration in milliseconds, including any fraction.
 */
function nanosToMillis(nanos: bigint) {
  return Number(nanos) / 1e6;
}

/**
 * Describe the end of an operation without its failure cause.
 * @param result Outcome label recorded for the operation.
 * @returns A failure with a fixed message for failed operations, otherwise a success.
 */
function exitWithoutDetails(result: ReturnType<typeof outcome>) {
  return result === "failed" ? Exit.fail("failed") : Exit.void;
}

/** Record outcome and elapsed milliseconds, then end the span without exposing failure details. */
function finish(
  observer: Observer,
  context: OperationContext,
  { span, startTime, monotonicStart }: ReturnType<typeof begin>,
  exit: Exit.Exit<Position, unknown>,
) {
  const elapsed = observer.clock.monotonicTimeNanosUnsafe() - monotonicStart;

  const result = outcome(context.before, exit);

  observer.metrics.record(context.operation, result, nanosToMillis(elapsed));

  span.attribute("tessera.outcome", result);

  // The bridge serializes failure causes. Never hand it a caller's actual exit.
  span.end(startTime + elapsed, exitWithoutDetails(result));
}

/** Observe work through success, failure, or interruption without changing its outcome. */
function observe<A extends Position, E, R>(
  observer: Observer,
  context: OperationContext,
  work: (span: Tracer.Span) => Effect.Effect<A, E, R>,
) {
  return Effect.acquireUseRelease(
    Effect.sync(
      /** Create the operation span and capture its wall-clock and monotonic start times. */
      function startOperationSpan() {
        return begin(observer, context);
      },
    ),

    /** Pass the new operation span to the supplied work. */
    function runWorkWithSpan({ span }) {
      return work(span);
    },

    /** Return cleanup work that records the outcome and ends the span. */
    function prepareSpanCleanup(active, exit) {
      return Effect.sync(
        /** Record duration and outcome, then end the span without sharing failure details. */
        function recordOperationExit() {
          return finish(observer, context, active, exit);
        },
      );
    },
  );
}

/** Create an observer for start and step spans under the parent run. */
function observeStep(
  observer: Observer,
  parent: Tracer.Span,
  tags: ReturnType<typeof correlation>,
): Step {
  /** Describe the start, which has no prior progress to report. */
  function startContext(): OperationContext {
    return {
      operation: "start",
      parent,
      attributes: tags.root,
    };
  }

  /** Describe a step by its prior progress, with the root tags beside the step tags. */
  function stepContext(before: Position["progress"]): OperationContext {
    // A worker can stop before it ever exports the root, so every step repeats the root tags.
    const attributes = {
      ...tags.root,
      ...tags.step(before),
    };

    return {
      operation: "step",
      parent,
      before,
      attributes,
    };
  }

  return (
    /** Distinguish starts from later steps and attach progress attributes only to steps. */
    function traceStartOrStep(input, work) {
      /** Return the supplied work unchanged, because it does not use its own span. */
      function supplyWork() {
        return work;
      }

      const context = input === "start" ? startContext() : stepContext(input.progress);

      return observe(observer, context, supplyWork);
    }
  );
}

/** Create a run observer that uses the supplied key for correlation. */
function observeRun(observer: Observer, key: KeyObject) {
  return (
    /** Return a deferred run that traces work and its steps under one root span. */
    function run<A extends Position, E, R>(
      identity: Identity,
      perform: (step: Step) => Effect.Effect<A, E, R>,
    ) {
      return Effect.suspend(
        /** Derive correlation attributes from the key and identity, then observe the root run. */
        function prepareRunTrace() {
          const tags = correlation(key, identity);

          const root = {
            operation: "run",
            attributes: tags.root,
          } as const;

          return observe(
            observer,
            root,
            /** Run the supplied work with a step observer tied to the parent span. */
            function performRunWithSteps(parent) {
              return perform(observeStep(observer, parent, tags));
            },
          );
        },
      );
    }
  );
}

/**
 * Own the exporter until scope exit. Transport failures only affect the diagnostic snapshot.
 * @param options Exporter, correlation key and sampling rate for this scope.
 * @returns A run observer and a snapshot of operation metrics and delivery counts.
 */
export const openDiagnostics = Effect.fn(function* (options: Options) {
  const transport = delivery(options.exporter);

  const provider = yield* Effect.acquireRelease(
    Effect.sync(
      /** Build the tracing provider from diagnostic settings and span delivery. */
      function createTraceProvider() {
        return providerFor(options, transport);
      },
    ),

    /** Arrange for scope exit to wait for the tracing provider to shut down. */
    function awaitProviderShutdown(provider) {
      return Effect.promise(
        /** Start provider shutdown and return its completion promise. */
        function shutDownTraceProvider() {
          return provider.shutdown();
        },
      );
    },
  );

  const tracer = yield* OtelTracer.make.pipe(
    Effect.provideService(OtelTracer.OtelTracer, provider.getTracer("tessera.guided")),
  );

  const clock = yield* Clock.Clock;

  const metrics = measurements();

  const key = createSecretKey(Redacted.value(options.key));

  return {
    run: observeRun(
      {
        clock,
        tracer,
        metrics,
      },
      key,
    ),

    /** Return the current operation metrics and span delivery statistics together. */
    snapshot: () => ({
      metrics: metrics.snapshot(),
      delivery: transport.snapshot(),
    }),
  };
});
