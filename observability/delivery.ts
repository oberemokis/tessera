import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace";

/** Most ended spans that may wait in the queue. Delivery drops later ones. */
const capacity = 128;

/** Longest wait for one exporter operation, in milliseconds. */
const deadlineMs = 1000;

/** Outcome of waiting for one exporter operation: an export, a flush or a shutdown. */
type Result =
  /** The operation resolved before the deadline. */
  | "completed"
  /** The operation threw or rejected. An export also rejects on a nonzero export code. */
  | "failed"
  /** The deadline passed before the operation settled, so it may still be running. */
  | "timeout";

/**
 * Start an exporter operation with tracing suppressed and without the caller's context.
 * @param work Export, flush or shutdown to start.
 * @returns The operation's own promise. A synchronous throw reaches the caller.
 */
function startOutsideCallerTrace(work: () => Promise<void>) {
  // Instrumented transports must not forward a caller's trace headers or baggage.
  return context.with(suppressTracing(ROOT_CONTEXT), work);
}

/**
 * Limit the wait for one exporter operation without cancelling it.
 * @param work Export, flush or shutdown to start outside the caller's trace context.
 * @returns The first observed outcome: completed, failed or timeout. The promise never rejects.
 */
async function bounded(work: () => Promise<void>): Promise<Result> {
  let timer:
    /** The timer reference lets cleanup cancel the pending deadline. */
    | NodeJS.Timeout
    /** The operation has no timer reference before scheduling its deadline. */
    | undefined;

  const timeout = new Promise<"timeout">(
    /** Start the deadline and keep its timer so that cleanup can cancel it. */
    function scheduleExporterTimeout(resolve) {
      timer = setTimeout(
        /** Report a timeout once the deadline passes. */
        function reportExporterTimeout() {
          return resolve("timeout");
        },
        deadlineMs,
      );
    },
  );

  /** Report success if the operation resolves before the deadline. */
  function reportExporterSuccess() {
    return "completed" as const;
  }

  try {
    const pending = startOutsideCallerTrace(work);

    return await Promise.race([timeout, pending.then(reportExporterSuccess)]);
  } catch {
    // An exporter error may include credentials or the rejected payload, so never forward it.
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Adapt the exporter's callback API to a promise.
 * @param exporter Transport that receives the batch.
 * @param batch Ended spans to export together.
 * @returns A promise that resolves on export code zero and rejects on any other code or error.
 */
function send(exporter: SpanExporter, batch: ReadableSpan[]) {
  return new Promise<void>(
    /** Submit the batch and forward asynchronous exporter errors to the caller. */
    function startBatchExport(resolve, reject) {
      const pending = exporter.export(
        batch,
        /** Accept export code zero and reject every other code. */
        function settleBatchExport(result) {
          if (result.code === 0) {
            resolve();
          } else {
            reject();
          }
        },
      );

      // An async implementation of the callback API may also reject.
      void Promise.resolve(pending).catch(reject);
    },
  );
}

/**
 * Own a single exporter. Never perform transport I/O on the span-ending stack.
 * @param exporter Transport reserved for this delivery, which also shuts it down.
 * @returns A span processor that feeds the exporter and a snapshot of loss and failure counts.
 */
export function delivery(exporter: SpanExporter) {
  const stats = {
    lostSpans: 0,
    exportFailures: 0,
    flushFailures: 0,
    shutdownFailures: 0,
  };

  const queue: ReadableSpan[] = [];

  let active:
    /** A promise tracks scheduled or ongoing queue draining. */
    | Promise<void>
    /** The queue has no scheduled or running drain. */
    | undefined;

  let accepting = true;

  /** Reject and count as lost every span that ends from now on. */
  function closeQueue() {
    accepting = false;
  }

  /** Stop accepting spans, count queued spans as lost, and clear the queue. */
  function abandonQueue() {
    // A missing callback may leave work in flight. Never start overlapping exports.
    closeQueue();

    stats.lostSpans += queue.length;

    queue.length = 0;
  }

  /** Move every queued span into one batch and record the batch size. */
  function takeQueuedBatch() {
    const spans = queue.splice(0);

    // The exporter receives this array and may empty it, so count its spans before the export.
    const size = spans.length;

    return {
      spans,
      size,
    };
  }

  /** Count one failed or timed-out export and every span submitted with it. */
  function recordFailedExport(size: number) {
    stats.exportFailures++;

    stats.lostSpans += size;
  }

  /** Let the next ended span schedule a new drain. */
  function allowNextDrain() {
    active = undefined;
  }

  /** Export batches one at a time until the queue is empty, abandoning it after a timeout. */
  async function drain() {
    while (queue.length) {
      const { spans, size } = takeQueuedBatch();

      const result = await bounded(
        /** Send the current span batch through the owned exporter. */
        function sendSpanBatch() {
          return send(exporter, spans);
        },
      );

      if (result === "completed") {
        continue;
      }

      recordFailedExport(size);

      if (result === "timeout") {
        abandonQueue();
      }
    }

    // Never `await` between the empty queue check and this reset. A span that ends between them
    // would see an active drain, schedule none and stay undelivered.
    allowNextDrain();
  }

  /** Defer export until the current span-ending stack has returned. */
  function scheduleDrain() {
    return Promise.resolve().then(drain);
  }

  /** Queue ended spans for deferred export, counting rejected spans as lost. */
  function onEnd(span: ReadableSpan) {
    /** Delivery no longer accepts spans or the queue is at capacity. */
    function isQueueClosedOrFull() {
      return !accepting || queue.length === capacity;
    }

    if (isQueueClosedOrFull()) {
      stats.lostSpans++;

      return;
    }

    queue.push(span);

    active ??= scheduleDrain();
  }

  /** Wait for active exports, request an optional flush, and count failures or timeouts. */
  async function forceFlush() {
    await active;

    const result = await bounded(
      /** Request a flush only if the exporter supports it. */
      async function flushIfSupported() {
        return exporter.forceFlush?.();
      },
    );

    if (result !== "completed") {
      stats.flushFailures++;
    }
  }

  /** Stop accepting spans, flush, then shut down the exporter and count failures. */
  async function shutdown() {
    // A span accepted after the final flush could start an export while the exporter shuts down.
    closeQueue();

    await forceFlush();

    const result = await bounded(
      /** Request shutdown of the delivery processor's exporter. */
      function shutDownExporter() {
        return exporter.shutdown();
      },
    );

    if (result !== "completed") {
      stats.shutdownFailures++;
    }
  }

  const processor: SpanProcessor = {
    /** Ignore span starts and leave delivery state unchanged. */
    onStart() {},
    onEnd,
    forceFlush,
    shutdown,
  };

  return {
    processor,
    /** Copy the lost-span count and export, flush, and shutdown failure counts. */
    snapshot: () => ({
      ...stats,
    }),
  };
}
