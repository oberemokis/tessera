import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace";

const capacity = 128;
const deadlineMs = 1000;

type Result = "sent" | "failed" | "timeout";

async function bounded(work: () => Promise<void>): Promise<Result> {
  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), deadlineMs);
  });

  try {
    // Instrumented transports must not forward a caller's trace headers or baggage.
    const pending = context.with(suppressTracing(ROOT_CONTEXT), work);

    return await Promise.race([timeout, pending.then(() => "sent" as const)]);
  } catch {
    // An exporter error may include credentials or the rejected payload.
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

function send(exporter: SpanExporter, batch: ReadableSpan[]) {
  return new Promise<void>((resolve, reject) => {
    const pending = exporter.export(batch, (result) => {
      if (result.code === 0) resolve();
      else reject();
    });

    // An async implementation of the callback API may also reject.
    void Promise.resolve(pending).catch(reject);
  });
}

/** Own a single exporter. Never perform transport I/O on the span-ending stack. */
export function delivery(exporter: SpanExporter) {
  const stats = { lostSpans: 0, exportFailures: 0, flushFailures: 0, shutdownFailures: 0 };
  const queue: ReadableSpan[] = [];
  let active: Promise<void> | undefined;
  let accepting = true;

  function abandonQueue() {
    // A missing callback may leave work in flight. Never start overlapping exports.
    accepting = false;
    stats.lostSpans += queue.length;
    queue.length = 0;
  }

  async function drain() {
    while (queue.length) {
      const batch = queue.splice(0);
      const size = batch.length;
      const result = await bounded(() => send(exporter, batch));
      if (result === "sent") continue;

      stats.exportFailures++;
      stats.lostSpans += size;

      if (result === "timeout") abandonQueue();
    }

    active = undefined;
  }

  function onEnd(span: ReadableSpan) {
    if (!accepting || queue.length === capacity) {
      stats.lostSpans++;
      return;
    }

    queue.push(span);
    active ??= Promise.resolve().then(drain);
  }

  async function forceFlush() {
    await active;

    const result = await bounded(async () => exporter.forceFlush?.());
    if (result !== "sent") stats.flushFailures++;
  }

  async function shutdown() {
    accepting = false;
    await forceFlush();

    const result = await bounded(() => exporter.shutdown());
    if (result !== "sent") stats.shutdownFailures++;
  }

  const processor: SpanProcessor = { onStart() {}, onEnd, forceFlush, shutdown };

  return { processor, snapshot: () => ({ ...stats }) };
}
