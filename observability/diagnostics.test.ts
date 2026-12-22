import { randomBytes } from "node:crypto";
import { it } from "@effect/vitest";
import {
  context,
  createTraceState,
  defaultTextMapSetter,
  propagation,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import {
  isTracingSuppressed,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { TracerProvider, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import { Cause, Clock, Effect, Exit, Redacted, Schema as S } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import type { Work } from "../core/guided.ts";
import { OperationId } from "../core/vocabulary.ts";
import { delivery } from "./delivery.ts";
import { openDiagnostics, type Step } from "./diagnostics.ts";
import type { Position } from "./signals.ts";
import { asyncContext, collector, pseudonym, publicFields, spanNames } from "./trace-fixture.ts";

const marker = "private-prompt-never-export";

const key = Redacted.make(randomBytes(32));

const identity = {
  projectId: marker,
  runId: marker,
  taskId: marker,
  executionId: marker,
};

const waiting = {
  progress: {
    _tag: "waiting",
  },
} as const;

/** Keep the grant and workspace that one attempt retains across its phases. */
const attemptWork = {
  grant: S.decodeUnknownSync(OperationId)("OP-1"),
  lease: {
    path: "/workspace",
    generation: "0f8fad5b-d9cb-469f-a165-70867728950e",
    identity: "c".repeat(64),
  },
} satisfies Pick<
  Work,
  /** Select the operation grant of the attempt. */
  | "grant"
  /** Select the workspace lease of the attempt. */
  | "lease"
>;

/** Describe a first attempt whose captured revision awaits verification. */
const verifyingFirstAttempt = {
  progress: {
    _tag: "verify",
    ...attemptWork,
    attempt: 1,
    session: "session-1",
    reference: "output-1",
    revision: "d".repeat(64),
  },
} satisfies Position;

/** Describe the second attempt that opens after verification rejects the first one. */
const openingSecondAttempt = {
  progress: {
    _tag: "open",
    ...attemptWork,
    attempt: 2,
  },
} satisfies Position;

/** Receive the position that every waiting run returns. */
type WaitingPosition = typeof waiting;

/** Receive the identifiers that link one span to another. */
type SpanIdentifiers = {
  /** Identify one span, absent when no such span was exported. */
  readonly spanId: string | undefined;

  /** Identify the trace, absent when no such span was exported. */
  readonly traceId: string | undefined;
};

/** Receive the run results, metrics and delivery counts of one diagnostics scope. */
type DiagnosticsSnapshot = Awaited<ReturnType<typeof exercise>>;

/** Receive the propagation state that is active at one point of a call. */
type TransportContext = ReturnType<typeof transportContext>;

/** Receive one exported span attribute, absent when the span does not carry it. */
type Attribute = ReadableSpan["attributes"][string];

/** Select the diagnostics settings that decide whether traces are sampled. */
type SamplingSettings = Omit<Parameters<typeof openDiagnostics>[0], "exporter">;

it.effect(
  "isolate private annotations, nested spans and the original failure",
  /** The original error survives; only Tessera error spans export, without events or secrets. */
  function isolatePrivateFailureDetails() {
    return Effect.gen(
      /** Verify error identity, then the names, status, events and fields of exported spans. */
      function* verifyFailurePrivacy() {
        const { exporter, spans } = collector();

        const error = Error(marker);

        const work = Effect.fail(error).pipe(
          Effect.withSpan(marker, {
            attributes: {
              marker,
            },
          }),
        );

        const result = yield* Effect.scoped(
          Effect.gen(
            /** Capture the failure from a run with private span annotations. */
            function* captureAnnotatedFailure() {
              const diagnostics = yield* openDiagnostics({
                exporter,
                key,
                sampleRate: 1,
              });

              return yield* Effect.result(
                diagnostics
                  .run(
                    identity,
                    /** Submit the failing work as the initial step. */
                    function startFailingWork(step) {
                      return step("start", work);
                    },
                  )
                  .pipe(
                    Effect.annotateSpans({
                      payload: marker,
                    }),
                  ),
              );
            },
          ),
        );

        /** Expose the original failure by identity and distinguish a successful result. */
        function observedFailure() {
          return result._tag === "Failure" && result.failure;
        }

        expectOriginalError(observedFailure(), error);

        expectOnlyDiagnosticSpans(spanNames(spans), ["tessera.start", "tessera.run"]);

        /** Return true when the span reports an error and contains no events. */
        function hasErrorWithoutEvents(span: ReadableSpan) {
          return span.status.code === SpanStatusCode.ERROR && !span.events.length;
        }

        /** Check every span for an error status and absent events. */
        function errorsWithoutEvents() {
          return spans.every(hasErrorWithoutEvents);
        }

        expectErrorsWithoutEvents(errorsWithoutEvents(), true);

        /** Project the externally visible fields of every span. */
        function exportedFields() {
          return spans.map(publicFields);
        }

        expectPrivateMarkerAbsent(JSON.stringify(exportedFields()), marker);
      },
    );
  },
);

/** The caller receives the original error object from the failed work. */
function expectOriginalError(observed: Error | false, expected: Error) {
  expect(observed).toBe(expected);
}

/** Only the Tessera start and run spans reach the exporter, in that order. */
function expectOnlyDiagnosticSpans(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Both exported spans report errors and contain no events. */
function expectErrorsWithoutEvents(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The exported spans omit the private marker from all public fields. */
function expectPrivateMarkerAbsent(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

it.effect(
  "end interrupted work without replacing the interrupt with a domain failure",
  /** Diagnostics end the span without turning interruption into a domain failure. */
  function preserveRunInterruption() {
    return Effect.gen(
      /** Inspect the exit cause and exported outcome after interrupting a run. */
      function* verifyInterruptedRun() {
        const { exporter, spans } = collector();

        const result = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(
              /** Open diagnostics and execute work that immediately interrupts itself. */
              function* runInterruptingWork() {
                const diagnostics = yield* openDiagnostics({
                  exporter,
                  key,
                  sampleRate: 1,
                });

                return yield* diagnostics.run(
                  identity,
                  /** Interrupt the run immediately instead of returning a position. */
                  function interruptCurrentRun() {
                    return Effect.interrupt;
                  },
                );
              },
            ),
          ),
        );

        /** Reject a failure that includes defects or ordinary errors alongside interruption. */
        function onlyInterrupted() {
          return Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause);
        }

        expectOnlyInterruptions(onlyInterrupted(), true);

        /** Return the operation outcome recorded on the span. */
        function spanOutcome(span: ReadableSpan) {
          return span.attributes["tessera.outcome"];
        }

        /** Keep the outcome for each recorded span. */
        function spanOutcomes() {
          return spans.map(spanOutcome);
        }

        expectSingleInterruptedSpan(spanOutcomes(), ["interrupted"]);
      },
    );
  },
);

/** The run exits with only interruptions in its failure cause. */
function expectOnlyInterruptions(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The exporter receives one span reporting an interrupted outcome. */
function expectSingleInterruptedSpan(observed: readonly Attribute[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it.effect(
  "measure the Effect lifetime in milliseconds and preserve the original result",
  /** Diagnostics record run duration in milliseconds without changing the returned position. */
  function measureRunLifetime() {
    return Effect.gen(
      /** Compare the run metric and span duration against 175 milliseconds. */
      function* verifyRunTiming() {
        const { exporter, spans } = collector();

        const metrics = yield* Effect.scoped(
          Effect.gen(
            /** Run timed work, verify the waiting position, and return the metrics. */
            function* collectTimedRunMetrics() {
              const diagnostics = yield* openDiagnostics({
                exporter,
                key,
                sampleRate: 1,
              });

              const work = TestClock.adjust(175).pipe(Effect.as(waiting));

              const value = yield* diagnostics.run(
                identity,
                /** Supply work that advances the test clock by 175 milliseconds. */
                function advanceTestClock() {
                  return work;
                },
              );

              expectWaitingPositions([value], [waiting]);

              return diagnostics.snapshot().metrics;
            },
          ),
        );

        expectRunTiming(
          metrics,
          spans,
          [
            {
              operation: "run",
              outcome: "completed",
              count: 1,
              durationMs: 175,
            },
          ],
          [0, 175_000_000],
        );
      },
    );
  },
);

/** The run metric and exported span must agree on elapsed time. */
function expectRunTiming(
  observedMetrics: DiagnosticsSnapshot["metrics"],
  observedSpans: readonly ReadableSpan[],
  expectedMeasurements: DiagnosticsSnapshot["metrics"],
  expectedDuration: ReadableSpan["duration"],
) {
  expect(observedMetrics).toEqual(expectedMeasurements);

  expect(observedSpans[0]?.duration).toEqual(expectedDuration);
}

/** Each run returns the original waiting position object, once for every expected run. */
function expectWaitingPositions(
  observed: readonly WaitingPosition[],
  expected: readonly WaitingPosition[],
) {
  expect(observed).toHaveLength(expected.length);

  /** The result is the very object that the run's work produced. */
  function expectOriginalPosition(position: WaitingPosition, index: number) {
    expect(position).toBe(expected[index]);
  }

  observed.forEach(expectOriginalPosition);
}

it.effect(
  "measure elapsed time on the monotonic clock when the wall clock jumps",
  /** A wall clock correction changes neither the recorded duration nor the span's. */
  function measureAcrossWallClockJump() {
    return Effect.gen(
      /** Run work under a clock whose wall time moves back while monotonic time advances. */
      function* verifyMonotonicDuration() {
        const { exporter, spans } = collector();

        const time = {
          wallNanos: 7_200_000_000_000n,
          monotonicNanos: 0n,
        };

        const current = yield* Clock.Clock;

        const clock: Clock.Clock = {
          ...current,

          /** Read the wall time that the work moves back. */
          currentTimeNanosUnsafe() {
            return time.wallNanos;
          },

          /** Read the monotonic time that the work advances. */
          monotonicTimeNanosUnsafe() {
            return time.monotonicNanos;
          },
        };

        /** Let 25 monotonic milliseconds pass while the wall clock steps back an hour. */
        function passTimeAcrossCorrection() {
          time.monotonicNanos += 25_000_000n;

          time.wallNanos -= 3_600_000_000_000n;
        }

        const work = Effect.sync(passTimeAcrossCorrection).pipe(Effect.as(waiting));

        const metrics = yield* Effect.scoped(
          Effect.gen(
            /** Open diagnostics on the replacement clock, run the work and return the metrics. */
            function* collectRunMetrics() {
              const diagnostics = yield* openDiagnostics({
                exporter,
                key,
                sampleRate: 1,
              }).pipe(Effect.provideService(Clock.Clock, clock));

              yield* diagnostics.run(
                identity,
                /** Supply the work that moves both clocks. */
                function moveBothClocks() {
                  return work;
                },
              );

              return diagnostics.snapshot().metrics;
            },
          ),
        );

        expectMonotonicRunMetric(metrics, [
          {
            operation: "run",
            outcome: "completed",
            count: 1,
            durationMs: 25,
          },
        ]);

        // The span's end must come from elapsed time, because the wall clock now reads earlier.
        expectMonotonicSpanDuration(spanNamed(spans, "tessera.run")?.duration, [0, 25_000_000]);
      },
    );
  },
);

/** The run span lasts 25 milliseconds, written as whole seconds and nanoseconds. */
function expectMonotonicSpanDuration(
  observed: ReadableSpan["duration"] | undefined,
  expected: ReadableSpan["duration"],
) {
  expect(observed).toStrictEqual(expected);
}

/** The run metric records the 25 milliseconds that passed on the monotonic clock. */
function expectMonotonicRunMetric(
  observed: DiagnosticsSnapshot["metrics"],
  expected: DiagnosticsSnapshot["metrics"],
) {
  expect(observed).toStrictEqual(expected);
}

test(
  "drop overflow without displacing earlier spans or retrying them",
  /** Delivery keeps the earliest spans in order and drops overflow without retries. */
  async function dropOverflowSpans() {
    const { exporter, spans } = collector();

    const transport = delivery(exporter);

    const provider = new TracerProvider({
      spanProcessors: [transport.processor],
    });

    const tracer = provider.getTracer("burst");

    try {
      for (let index = 0; index < 300; index++) {
        tracer.startSpan(String(index)).end();
      }
    } finally {
      await provider.shutdown();
    }

    /** Convert the zero-based burst index into the expected span name. */
    function expectedBurstSpanName(_value: unknown, i: number) {
      return String(i);
    }

    /** Only the first 128 spans fit in this transport. */
    function expectedBurst() {
      return Array.from(
        {
          length: 128,
        },
        expectedBurstSpanName,
      );
    }

    expectFirstSpansInOrder(spanNames(spans), expectedBurst());

    expectOverflowLossCount(transport.snapshot().lostSpans, 172);
  },
);

/** The exporter receives only spans 0 through 127, once each in order. */
function expectFirstSpansInOrder(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Delivery reports 172 lost spans from the burst of 300. */
function expectOverflowLossCount(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

test.each<[string, SamplingSettings]>([
  [
    "a sampling rate above one",
    {
      sampleRate: 1.5,
      key,
    },
  ],
  [
    "a key shorter than 32 bytes",
    {
      sampleRate: 1,
      // One byte under the limit, so that a lower limit would let this key export.
      key: Redacted.make(randomBytes(31)),
    },
  ],
])(
  "disable trace export with %s",
  /** Invalid tracing settings disable export without disrupting work. */
  async function disableInvalidTraceExport(_difference, settings) {
    const { exporter, spans } = collector();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(
          /** Run a start step under invalid settings and verify the waiting position. */
          function* runWithInvalidSettings() {
            const diagnostics = yield* openDiagnostics({
              exporter,
              ...settings,
            });

            const result = yield* diagnostics.run(
              identity,
              /** Submit a successful start step that returns the waiting position. */
              function startWithWaitingPosition(step) {
                return step("start", Effect.succeed(waiting));
              },
            );

            expectWaitingPositions([result], [waiting]);
          },
        ),
      ),
    );

    expectNoTraceExport(spans, []);
  },
);

/** The invalid configuration sends no spans to the exporter. */
function expectNoTraceExport(observed: readonly ReadableSpan[], expected: readonly []) {
  expect(observed).toEqual(expected);
}

/**
 * Run distinct tasks in one diagnostics scope.
 * @param exporter Transport that receives the spans.
 * @param count Number of tasks to run.
 * @returns Every run result, with the metrics and delivery counts read after shutdown.
 */
async function exercise(exporter: SpanExporter, count = 1) {
  const { results, snapshot } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(
        /** Run tasks with distinct identifiers, keeping their results and the snapshot reader. */
        function* runDistinctTasks() {
          const diagnostics = yield* openDiagnostics({
            exporter,
            key,
            sampleRate: 1,
          });

          const results: WaitingPosition[] = [];

          for (let index = 0; index < count; index++) {
            const next = {
              ...identity,
              taskId: String(index),
            };

            const result = yield* diagnostics.run(
              next,
              /** Return the waiting position successfully for the current task. */
              function returnTaskWaitingPosition() {
                return Effect.succeed(waiting);
              },
            );

            results.push(result);
          }

          return {
            results,
            snapshot: diagnostics.snapshot,
          };
        },
      ),
    ),
  );

  return {
    results,
    ...snapshot(),
  };
}

/**
 * Build a sampled caller context with private trace state and prompt baggage.
 * @returns A context that propagation would turn into headers.
 */
function callerContext() {
  const caller = trace.setSpanContext(ROOT_CONTEXT, {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    traceFlags: 1,
    traceState: createTraceState(`caller=${marker}`),
  });

  const baggage = propagation.createBaggage({
    prompt: {
      value: marker,
    },
  });

  return propagation.setBaggage(caller, baggage);
}

/**
 * Capture what the active context would propagate from this point.
 * @returns Propagation headers, parent span context, baggage and tracing suppression.
 */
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

test(
  "isolate export, flush and shutdown from caller trace headers and baggage",
  /** Export, flush, and shutdown run without caller trace data; the caller keeps its context. */
  async function isolateExporterContext() {
    const observed: TransportContext[] = [];

    const exporter: SpanExporter = {
      /** Defer both recording the export context and reporting success. */
      export(_, done) {
        setImmediate(
          /** Record the active transport context, then signal successful export. */
          function recordExportContext() {
            observed.push(transportContext());

            done({
              code: 0,
            });
          },
        );
      },

      /** Record the active transport context during the flush. */
      async forceFlush() {
        observed.push(transportContext());
      },

      /** Record the active transport context during exporter shutdown. */
      async shutdown() {
        observed.push(transportContext());
      },
    };

    const managerInstalled = context.setGlobalContextManager(asyncContext());

    expectContextManagerInstalled(managerInstalled, true);

    try {
      await context.with(
        callerContext(),
        /** Check the caller's headers, then confirm that diagnostics preserve its context. */
        async function verifyCallerContextPreservation() {
          const caller = transportContext();

          expectCallerPropagationHeaders(caller.headers, {
            traceparent: expect.any(String),
            tracestate: `caller=${marker}`,
            baggage: `prompt=${marker}`,
          });

          const { results } = await exercise(exporter);

          expectCallerContextUnchanged(transportContext(), caller);

          expectWaitingPositions(results, [waiting]);
        },
      );
    } finally {
      context.disable();
    }

    expectIsolatedExporterContext(
      observed,
      Array<TransportContext>(3).fill({
        headers: {},
        parent: undefined,
        baggage: undefined,
        suppressed: true,
      }),
    );
  },
);

/** The tracing API successfully registers the global asynchronous context manager. */
function expectContextManagerInstalled(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Caller headers include a trace parent, marked trace state, and marked prompt baggage. */
function expectCallerPropagationHeaders(
  observed: TransportContext["headers"],
  expected: TransportContext["headers"],
) {
  expect(observed).toMatchObject(expected);
}

/** Diagnostics leave the caller's active context unchanged after export. */
function expectCallerContextUnchanged(observed: TransportContext, expected: TransportContext) {
  expect(observed).toEqual(expected);
}

/** All three exporter operations suppress tracing and receive no headers, parent, or baggage. */
function expectIsolatedExporterContext(
  observed: readonly TransportContext[],
  expected: readonly TransportContext[],
) {
  expect(observed).toEqual(expected);
}

test(
  "flush pending spans before shutting down the exporter",
  /** The exporter delivers pending spans before shutdown clears the queue. */
  async function flushBeforeShutdown() {
    const pending: ReadableSpan[] = [];

    const delivered: ReadableSpan[] = [];

    let stopped = false;

    const { results } = await exercise({
      /** Defer buffering the span batch and reporting export success. */
      export(batch, done) {
        setImmediate(
          /** Append the batch to pending spans, then signal successful export. */
          function queuePendingSpans() {
            pending.push(...batch);

            done({
              code: 0,
            });
          },
        );
      },

      /** Copy pending spans to the delivery list without clearing the queue. */
      async forceFlush() {
        delivered.push(...pending);
      },

      /** Mark the exporter as stopped and clear all pending spans. */
      async shutdown() {
        stopped = true;

        pending.length = 0;
      },
    });

    expectExporterStopped(stopped, true);

    expectSingleRunDelivery(spanNames(delivered), ["tessera.run"]);

    expectEmptyPendingQueue(pending, []);

    expectWaitingPositions(results, [waiting]);
  },
);

/** The exporter stops when the diagnostics scope closes. */
function expectExporterStopped(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The delivered batch contains only the Tessera run span. */
function expectSingleRunDelivery(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Exporter shutdown leaves no spans in the pending queue. */
function expectEmptyPendingQueue(observed: readonly ReadableSpan[], expected: readonly []) {
  expect(observed).toEqual(expected);
}

test(
  "bound a stalled delivery and keep metric cardinality independent of task count",
  /** Diagnostics finish despite stalled export, count the losses and aggregate one metric. */
  async function boundStalledDelivery() {
    const {
      results,
      metrics,
      delivery: stalledCounts,
    } = await exercise(
      {
        /** Simulate a stalled export by never signaling completion. */
        export() {},

        /** Complete shutdown without waiting for the stalled export. */
        async shutdown() {},
      },
      300,
    );

    expectWaitingPositions(results, Array<WaitingPosition>(300).fill(waiting));

    expectStalledDelivery(stalledCounts, 300, 1);

    expectCombinedRunMetric(metrics, [
      {
        operation: "run",
        outcome: "completed",
        count: 300,
        durationMs: expect.any(Number),
      },
    ]);
  },
);

/** Stalled delivery counts every lost span and the failed export. */
function expectStalledDelivery(
  observed: DiagnosticsSnapshot["delivery"],
  expectedLost: number,
  expectedFailures: number,
) {
  expect(observed.lostSpans).toBe(expectedLost);

  expect(observed.exportFailures).toBe(expectedFailures);
}

/** One metric records 300 completed runs and their duration in milliseconds. */
function expectCombinedRunMetric(
  observed: DiagnosticsSnapshot["metrics"],
  expected: DiagnosticsSnapshot["metrics"],
) {
  expect(observed).toEqual(expected);
}

test(
  "contain exporter exceptions and attempt shutdown even after a flush failure",
  /** Diagnostics contain and count exporter errors, attempting shutdown after a failed flush. */
  async function containExporterFailures() {
    const { results, delivery: failureCounts } = await exercise({
      /** Throw an error containing the private marker during span export. */
      export() {
        throw Error(marker);
      },

      /** Reject the flush with an error containing the private marker. */
      async forceFlush() {
        throw Error(marker);
      },

      /** Reject shutdown with an error containing the private marker. */
      async shutdown() {
        throw Error(marker);
      },
    });

    expectDeliveryFailureCounts(failureCounts, {
      lostSpans: 1,
      exportFailures: 1,
      flushFailures: 1,
      shutdownFailures: 1,
    });

    expectWaitingPositions(results, [waiting]);
  },
);

/** Delivery records one lost span and one failure each for export, flush, and shutdown. */
function expectDeliveryFailureCounts(
  observed: DiagnosticsSnapshot["delivery"],
  expected: DiagnosticsSnapshot["delivery"],
) {
  expect(observed).toEqual(expected);
}

test(
  "correlate a resumed execution across client traces only under the same key",
  /** Only the same key keeps the execution pseudonym across traces; it differs from the task's. */
  async function correlateResumedExecution() {
    const { exporter, spans } = collector();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(
          /** Run the same execution twice using one correlation key. */
          function* repeatExecutionWithSameKey() {
            const diagnostics = yield* openDiagnostics({
              exporter,
              key,
              sampleRate: 1,
            });

            yield* diagnostics.run(
              identity,
              /** Return the waiting position for the first run. */
              function initialRunPosition() {
                return Effect.succeed(waiting);
              },
            );

            yield* diagnostics.run(
              identity,
              /** Return the same waiting position for the resumed run. */
              function resumedRunPosition() {
                return Effect.succeed(waiting);
              },
            );
          },
        ),
      ),
    );

    const rotated = collector();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(
          /** Run the same execution with a new key and separate exporter. */
          function* repeatWithRotatedKey() {
            const diagnostics = yield* openDiagnostics({
              exporter: rotated.exporter,
              key: Redacted.make(randomBytes(32)),
              sampleRate: 1,
            });

            yield* diagnostics.run(
              identity,
              /** Return the waiting position for the run under the new key. */
              function rotatedKeyRunPosition() {
                return Effect.succeed(waiting);
              },
            );
          },
        ),
      ),
    );

    /** Read the execution identifier from the span's attributes. */
    function spanExecutionIdentifier(span: ReadableSpan) {
      return span.attributes["tessera.execution"];
    }

    /** Collect execution identifiers from both spans for comparison. */
    function collectExecutionIdentifiers() {
      return spans.map(spanExecutionIdentifier);
    }

    const [initialId, resumedId] = collectExecutionIdentifiers();

    const rotatedId = rotated.spans[0]?.attributes["tessera.execution"];

    const taskId = spans[0]?.attributes["tessera.task"];

    // Absent attributes would satisfy the inequalities below, so require every pseudonym first.
    expectExecutionPseudonyms([initialId, resumedId, rotatedId], [pseudonym, pseudonym, pseudonym]);

    expectTaskPseudonym(taskId, pseudonym);

    expectResumedExecutionIdentifier(resumedId, initialId);

    expectTaskDistinctFromExecution(taskId, initialId);

    expectRotatedExecutionIdentifier(rotatedId, initialId);

    /** Read the trace identifier from the span's context. */
    function spanTraceIdentifier(span: ReadableSpan) {
      return span.spanContext().traceId;
    }

    /** Return trace identifiers without deduplication. */
    function spanTraces() {
      return spans.map(spanTraceIdentifier);
    }

    expectSeparateClientTraces(new Set(spanTraces()).size, 2);
  },
);

/** The initial, resumed and rotated runs each report an execution pseudonym. */
function expectExecutionPseudonyms(observed: readonly Attribute[], expected: readonly Attribute[]) {
  expect(observed).toStrictEqual(expected);
}

/** The initial run reports a task pseudonym. */
function expectTaskPseudonym(observed: Attribute, expected: Attribute) {
  expect(observed).toStrictEqual(expected);
}

/** A resume under the same key keeps the execution identifier. */
function expectResumedExecutionIdentifier(observed: Attribute, expected: Attribute) {
  expect(observed).toBe(expected);
}

/** The task and execution pseudonyms differ although their raw identifiers are equal. */
function expectTaskDistinctFromExecution(observed: Attribute, expected: Attribute) {
  expect(observed).not.toBe(expected);
}

/** The two runs use distinct trace identifiers. */
function expectSeparateClientTraces(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Changing the key changes the identifier for the same execution. */
function expectRotatedExecutionIdentifier(observed: Attribute, expected: Attribute) {
  expect(observed).not.toBe(expected);
}

/**
 * Find the exported span of one operation.
 * @param spans Spans that the exporter received.
 * @param name Full span name, including the tessera prefix.
 * @returns The first span with that name, or undefined when none was exported.
 */
function spanNamed(spans: readonly ReadableSpan[], name: string) {
  /** Match the requested operation name. */
  function hasName(span: ReadableSpan) {
    return span.name === name;
  }

  return spans.find(hasName);
}

it.effect(
  "repeat the run pseudonyms and add the phase on a step span",
  /** A step span identifies its execution without the run span, and also records its phase. */
  function repeatRunPseudonymsOnStep() {
    return Effect.gen(
      /** Trace a start and a later step, then compare the step span with the run span. */
      function* verifyStepAttributes() {
        const { exporter, spans } = collector();

        /** Start the run, then take one step from the waiting position it committed. */
        const startThenStep = Effect.fn(function* (step: Step) {
          const first = yield* step("start", Effect.succeed(waiting));

          return yield* step(first, Effect.succeed(waiting));
        });

        yield* Effect.scoped(
          Effect.gen(
            /** Open diagnostics and run the two operations under one run span. */
            function* traceStartAndStep() {
              const diagnostics = yield* openDiagnostics({
                exporter,
                key,
                sampleRate: 1,
              });

              yield* diagnostics.run(identity, startThenStep);
            },
          ),
        );

        const runAttributes = spanNamed(spans, "tessera.run")?.attributes;

        const inherited = {
          "tessera.project": runAttributes?.["tessera.project"],
          "tessera.task": runAttributes?.["tessera.task"],
          "tessera.run": runAttributes?.["tessera.run"],
          "tessera.execution": runAttributes?.["tessera.execution"],
        };

        // Two absent attributes would compare equal, so require the run span's values first.
        expectRunPseudonyms(inherited, {
          "tessera.project": pseudonym,
          "tessera.task": pseudonym,
          "tessera.run": pseudonym,
          "tessera.execution": pseudonym,
        });

        expectStepAttributes(spanNamed(spans, "tessera.step")?.attributes, {
          ...inherited,
          "tessera.phase": "waiting",
          "tessera.outcome": "completed",
        });
      },
    );
  },
);

/** The run span carries all four correlation pseudonyms. */
function expectRunPseudonyms(
  observed: ReadableSpan["attributes"],
  expected: ReadableSpan["attributes"],
) {
  expect(observed).toStrictEqual(expected);
}

/** The step span has exactly the run pseudonyms, its phase and its outcome. */
function expectStepAttributes(
  observed: ReadableSpan["attributes"] | undefined,
  expected: ReadableSpan["attributes"],
) {
  expect(observed).toStrictEqual(expected);
}

/**
 * Trace a single step under a new run, then close the diagnostics scope.
 * @param before Committed position that precedes the step.
 * @param after Position that the step's work returns.
 * @returns The spans that the exporter received.
 */
const traceStep = Effect.fn(function* (before: Position, after: Position) {
  const { exporter, spans } = collector();

  yield* Effect.scoped(
    Effect.gen(
      /** Open diagnostics and take the step inside one run. */
      function* runSingleStep() {
        const diagnostics = yield* openDiagnostics({
          exporter,
          key,
          sampleRate: 1,
        });

        yield* diagnostics.run(
          identity,
          /** Move from the committed position to the observed one. */
          function takeStep(step) {
            return step(before, Effect.succeed(after));
          },
        );
      },
    ),
  );

  return spans;
});

it.effect(
  "nest a step span under the run span in the same trace",
  /** A step belongs to the run's trace as its child instead of starting a trace of its own. */
  function nestStepUnderRun() {
    return Effect.gen(
      /** Compare the step span's parent and trace with the run span's identifiers. */
      function* verifyStepParent() {
        const spans = yield* traceStep(waiting, waiting);

        const run = spanNamed(spans, "tessera.run")?.spanContext();

        const step = spanNamed(spans, "tessera.step");

        const runIdentifiers = {
          spanId: run?.spanId,
          traceId: run?.traceId,
        };

        // Two absent spans would compare equal, so require the run span's identifiers first.
        expectSpanIdentifiers(runIdentifiers, {
          spanId: expect.stringMatching(/^[a-f0-9]{16}$/u),
          traceId: expect.stringMatching(/^[a-f0-9]{32}$/u),
        });

        expectSpanIdentifiers(
          {
            spanId: step?.parentSpanContext?.spanId,
            traceId: step?.spanContext().traceId,
          },
          runIdentifiers,
        );
      },
    );
  },
);

/** The span and trace identifiers match the expected ones. */
function expectSpanIdentifiers(observed: SpanIdentifiers, expected: SpanIdentifiers) {
  expect(observed).toStrictEqual(expected);
}

it.effect(
  "report a retry when a step opens a higher attempt after verification",
  /** The step's outcome depends on the position that preceded it, not only on the result. */
  function reportRetriedStep() {
    return Effect.gen(
      /** Step from a first attempt under verification to an open second attempt. */
      function* verifyRetryOutcome() {
        const spans = yield* traceStep(verifyingFirstAttempt, openingSecondAttempt);

        const reported = spanNamed(spans, "tessera.step")?.attributes["tessera.outcome"];

        expectStepOutcome(reported, "retry");
      },
    );
  },
);

/** The step span reports the expected outcome label. */
function expectStepOutcome(observed: Attribute, expected: Attribute) {
  expect(observed).toBe(expected);
}
