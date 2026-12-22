import { setImmediate as runScheduledWork } from "node:timers/promises";
import { TracerProvider, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import { expect, it, vi } from "vitest";
import { delivery } from "./delivery.ts";
import { spanNames } from "./trace-fixture.ts";

/** Receive the arguments that delivery passes to one export call. */
type ExportArguments = Parameters<SpanExporter["export"]>;

/** Receive the loss and failure counters that delivery reports. */
type DeliveryCounts = ReturnType<ReturnType<typeof delivery>["snapshot"]>;

/**
 * Connect a real tracer to a new delivery of the exporter.
 * @param exporter Transport that the delivery owns.
 * @returns The delivery and a tracer whose ended spans enter its queue.
 */
function traced(exporter: SpanExporter) {
  const transport = delivery(exporter);

  const provider = new TracerProvider({
    spanProcessors: [transport.processor],
  });

  return {
    transport,
    tracer: provider.getTracer("delivery"),
  };
}

/**
 * Wrap one export behavior in an exporter whose shutdown always succeeds.
 * @param send Export method under test.
 * @returns An exporter without a flush method.
 */
function exporterWith(send: SpanExporter["export"]): SpanExporter {
  return {
    export: send,

    /** Succeed immediately, because these exporters hold no resources. */
    async shutdown() {},
  };
}

it(
  "counts a span ended after shutdown as lost without exporting it",
  /** A closed queue rejects a late span instead of starting another export. */
  async function rejectSpanAfterShutdown() {
    const exported: string[] = [];

    /** Record the batch and report success. */
    function acceptBatch(...[batch, done]: ExportArguments) {
      exported.push(...spanNames(batch));

      done({
        code: 0,
      });
    }

    const { tracer, transport } = traced(exporterWith(acceptBatch));

    const span = tracer.startSpan("late");

    await transport.processor.shutdown();

    span.end();

    // Flushing waits for any drain the late span scheduled, so a wrong export becomes visible.
    await transport.processor.forceFlush();

    expectExportedNames(exported, []);

    expectDeliveryCounts(transport.snapshot(), {
      lostSpans: 1,
      exportFailures: 0,
      flushFailures: 0,
      shutdownFailures: 0,
    });
  },
);

/** Leave the received batch as delivery handed it over. */
function keepBatch() {}

/** Empty the received array in place, as a transport that consumes its input would. */
function emptyBatch(batch: ReadableSpan[]) {
  batch.length = 0;
}

it.each<[string, readonly string[], (batch: ReadableSpan[]) => void, number]>([
  ["leaves the batch in place", ["only"], keepBatch, 1],
  ["empties the batch", ["first", "second"], emptyBatch, 2],
])(
  "counts every span of a refused batch when the exporter %s",
  /** A nonzero code loses the spans that were submitted, whatever happens to the array. */
  async function countRefusedBatch(_behavior, names, consume, lost) {
    /** Apply the row's handling to the batch, then refuse it. */
    function refuseBatch(...[batch, done]: ExportArguments) {
      consume(batch);

      // Only zero means success. One is the SDK's failure code.
      done({
        code: 1,
      });
    }

    const { tracer, transport } = traced(exporterWith(refuseBatch));

    // Ending the spans in one synchronous pass places them in the same batch.
    for (const name of names) {
      tracer.startSpan(name).end();
    }

    await transport.processor.forceFlush();

    expectDeliveryCounts(transport.snapshot(), {
      lostSpans: lost,
      exportFailures: 1,
      flushFailures: 0,
      shutdownFailures: 0,
    });
  },
);

it(
  "keeps delivering after an export promise rejects without a callback",
  /** A rejected export fails its own batch at once and leaves the queue open. */
  async function continueAfterRejectedExport() {
    const delivered: string[] = [];

    let rejected = false;

    /** Reject the first call without calling back, then accept every later batch. */
    async function rejectFirstExport(...[batch, done]: ExportArguments) {
      if (!rejected) {
        rejected = true;

        throw Error("export rejected");
      }

      delivered.push(...spanNames(batch));

      done({
        code: 0,
      });
    }

    const { tracer, transport } = traced(exporterWith(rejectFirstExport));

    tracer.startSpan("first").end();

    await transport.processor.forceFlush();

    tracer.startSpan("second").end();

    await transport.processor.forceFlush();

    expectExportedNames(delivered, ["second"]);

    expectDeliveryCounts(transport.snapshot(), {
      lostSpans: 1,
      exportFailures: 1,
      flushFailures: 0,
      shutdownFailures: 0,
    });
  },
);

it(
  "keeps an earlier delivery snapshot unchanged after a span is lost",
  /** A snapshot holds the counts at the time it was taken, not the live counters. */
  async function isolateDeliverySnapshot() {
    /** Refuse every batch with the SDK's failure code. */
    function refuseEveryBatch(...[, done]: ExportArguments) {
      done({
        code: 1,
      });
    }

    const { tracer, transport } = traced(exporterWith(refuseEveryBatch));

    const earlier = transport.snapshot();

    tracer.startSpan("refused").end();

    await transport.processor.forceFlush();

    const later = transport.snapshot();

    expectDeliveryCounts(earlier, {
      lostSpans: 0,
      exportFailures: 0,
      flushFailures: 0,
      shutdownFailures: 0,
    });

    expectDeliveryCounts(later, {
      lostSpans: 1,
      exportFailures: 1,
      flushFailures: 0,
      shutdownFailures: 0,
    });
  },
);

it(
  "delivers a span ended during an export in a second batch of its own",
  /** A span that ends behind an active export waits for it and is not left in the queue. */
  async function queueBehindActiveExport() {
    const batches: (readonly string[])[] = [];

    const firstExport = Promise.withResolvers<ExportArguments[1]>();

    /** Record each batch, hold the first result for the test and accept later batches at once. */
    function holdFirstExport(...[batch, done]: ExportArguments) {
      batches.push(spanNames(batch));

      if (batches.length === 1) {
        firstExport.resolve(done);

        return;
      }

      done({
        code: 0,
      });
    }

    const { tracer, transport } = traced(exporterWith(holdFirstExport));

    tracer.startSpan("first").end();

    const finishFirstExport = await firstExport.promise;

    tracer.startSpan("second").end();

    // A drain scheduled by the second span would now run and start an overlapping export.
    await runScheduledWork();

    const batchesInFlight = [...batches];

    finishFirstExport({
      code: 0,
    });

    await transport.processor.forceFlush();

    expectBatches(batchesInFlight, [["first"]]);

    expectBatches(batches, [["first"], ["second"]]);

    expectDeliveryCounts(transport.snapshot(), {
      lostSpans: 0,
      exportFailures: 0,
      flushFailures: 0,
      shutdownFailures: 0,
    });
  },
);

/** The exporter received exactly these batches, in order. */
function expectBatches(
  observed: readonly (readonly string[])[],
  expected: readonly (readonly string[])[],
) {
  expect(observed).toStrictEqual(expected);
}

it(
  "counts a span ended while shutdown flushes as lost without exporting it",
  /** Shutdown closes the queue before it waits for the exporter's flush. */
  async function rejectSpanDuringShutdown() {
    const exported: string[] = [];

    const flushStarted = Promise.withResolvers<void>();

    const flushReleased = Promise.withResolvers<void>();

    const transport = delivery({
      /** Record the batch and report success. */
      export(batch, done) {
        exported.push(...spanNames(batch));

        done({
          code: 0,
        });
      },

      /** Signal that the flush started, then stay pending until the test releases it. */
      async forceFlush() {
        flushStarted.resolve();

        await flushReleased.promise;
      },

      /** Succeed immediately, because this exporter holds no resources. */
      async shutdown() {},
    });

    const provider = new TracerProvider({
      spanProcessors: [transport.processor],
    });

    const span = provider.getTracer("delivery").startSpan("during-shutdown");

    const stopping = transport.processor.shutdown();

    await flushStarted.promise;

    span.end();

    // A wrongly accepted span would be exported now, while the flush is still pending.
    await runScheduledWork();

    flushReleased.resolve();

    await stopping;

    expectExportedNames(exported, []);

    expectDeliveryCounts(transport.snapshot(), {
      lostSpans: 1,
      exportFailures: 0,
      flushFailures: 0,
      shutdownFailures: 0,
    });
  },
);

it(
  "counts a flush and a shutdown that never settle once their deadlines pass",
  /** Each of the two waits ends after 1000 ms, so a hung exporter cannot block shutdown. */
  async function boundHungShutdown() {
    /** Return a promise that never settles, as a hung transport would. */
    function neverSettle() {
      return new Promise<void>(
        /** Keep the promise pending by calling neither settle function. */
        function keepPending() {},
      );
    }

    const transport = delivery({
      /** Ignore exports, because this scenario ends no span. */
      export() {},

      forceFlush: neverSettle,

      shutdown: neverSettle,
    });

    let returned = false;

    /** Note that the processor's shutdown call returned. */
    function markReturned() {
      returned = true;
    }

    vi.useFakeTimers();

    try {
      // Awaiting here would hang the test, not fail it, if a wait lost its deadline.
      void transport.processor.shutdown().then(markReturned);

      await vi.advanceTimersByTimeAsync(999);

      const beforeFlushDeadline = transport.snapshot();

      await vi.advanceTimersByTimeAsync(1);

      const atFlushDeadline = transport.snapshot();

      await vi.advanceTimersByTimeAsync(1000);

      expectDeliveryCounts(beforeFlushDeadline, {
        lostSpans: 0,
        exportFailures: 0,
        flushFailures: 0,
        shutdownFailures: 0,
      });

      expectDeliveryCounts(atFlushDeadline, {
        lostSpans: 0,
        exportFailures: 0,
        flushFailures: 1,
        shutdownFailures: 0,
      });

      expectDeliveryCounts(transport.snapshot(), {
        lostSpans: 0,
        exportFailures: 0,
        flushFailures: 1,
        shutdownFailures: 1,
      });

      expectShutdownReturned(returned, true);
    } finally {
      vi.useRealTimers();
    }
  },
);

/** The processor's shutdown call returns although the exporter never settles. */
function expectShutdownReturned(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The exporter accepted exactly these span names, in order. */
function expectExportedNames(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toStrictEqual(expected);
}

/** All four loss and failure counters equal the expected values. */
function expectDeliveryCounts(observed: DeliveryCounts, expected: DeliveryCounts) {
  expect(observed).toStrictEqual(expected);
}
