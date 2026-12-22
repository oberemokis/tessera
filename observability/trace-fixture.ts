import { AsyncLocalStorage } from "node:async_hooks";
import { type Context, type ContextManager, ROOT_CONTEXT } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import { expect } from "vitest";

/** Match a lowercase SHA-256 HMAC without recomputing it. */
export const pseudonym = expect.stringMatching(/^[a-f0-9]{64}$/u);

/** Read the name of one exported span. */
function spanName(span: ReadableSpan) {
  return span.name;
}

/**
 * List span names without reordering or deduplicating them.
 * @param spans Exported spans in the order the exporter received them.
 * @returns One name for each span, in the same order.
 */
export function spanNames(spans: readonly ReadableSpan[]) {
  return spans.map(spanName);
}

/** Copy the SDK's captured spans before shutdown clears them. */
export function collector() {
  const memory = new InMemorySpanExporter();

  const spans: ReadableSpan[] = [];

  const exporter: SpanExporter = {
    /** Keep each batch in memory and report its result through the SDK's callback. */
    export: memory.export.bind(memory),

    /** Forward the flush request to the in-memory span exporter. */
    forceFlush: () => memory.forceFlush(),

    /** Copy finished spans into the collector before shutting down the in-memory exporter. */
    async shutdown() {
      spans.push(...memory.getFinishedSpans());

      await memory.shutdown();
    },
  };

  return {
    exporter,
    spans,
  };
}

/** Include exception, parent and resource metadata in disclosure checks. */
export function publicFields(span: ReadableSpan) {
  return [
    span.name,
    span.attributes,
    span.status,
    span.events,
    span.links,
    span.resource.attributes,
    span.instrumentationScope,
    span.spanContext(),
    span.parentSpanContext,
  ];
}

/** Propagate the caller's OpenTelemetry context across promises in this test worker. */
export function asyncContext(): ContextManager {
  const storage = new AsyncLocalStorage<Context>();

  return {
    /** Return the current asynchronous context or default to the root context. */
    active: () => storage.getStore() ?? ROOT_CONTEXT,

    /** Run the callback under the supplied context, preserving its receiver and arguments. */
    with(current, fn, receiver, ...args) {
      return storage.run(
        current,
        /** Invoke the callback with the supplied receiver and arguments. */
        function invokeContextCallback() {
          return fn.apply(receiver, args);
        },
      );
    },

    /** Return the target unchanged without binding it to a context. */
    bind: (_, target) => target,

    /** Return the context manager without changing its state. */
    enable() {
      return this;
    },

    /** Disable asynchronous context storage and return the same manager. */
    disable() {
      storage.disable();

      return this;
    },
  };
}
