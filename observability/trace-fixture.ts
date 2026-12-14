import { AsyncLocalStorage } from "node:async_hooks";
import { type Context, type ContextManager, ROOT_CONTEXT } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";

/** Copy the SDK's captured spans before shutdown clears them. */
export function collector() {
  const memory = new InMemorySpanExporter();
  const spans: ReadableSpan[] = [];

  const exporter: SpanExporter = {
    export: memory.export.bind(memory),
    forceFlush: () => memory.forceFlush(),
    async shutdown() {
      spans.push(...memory.getFinishedSpans());
      await memory.shutdown();
    },
  };

  return { exporter, spans };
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
    active: () => storage.getStore() ?? ROOT_CONTEXT,
    with(current, fn, receiver, ...args) {
      return storage.run(current, () => fn.apply(receiver, args));
    },
    bind: (_, target) => target,
    enable() {
      return this;
    },
    disable() {
      storage.disable();
      return this;
    },
  };
}
