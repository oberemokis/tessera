import assert from "node:assert/strict";
import { DBOS } from "@dbos-inc/dbos-sdk";
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { PgClient } from "@effect/sql-pg";
import { OpenCode } from "@opencode/sdk";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Config, Effect, Layer, ManagedRuntime, Redacted } from "effect";

const config = await Effect.runPromise(
  Config.all({
    username: Config.String("POSTGRES_USER"),
    database: Config.String("POSTGRES_DB"),
    port: Config.Port("POSTGRES_PORT"),
    password: Config.Redacted("POSTGRES_PASSWORD"),
  }),
);
assert.notEqual(Redacted.value(config.password), "", "POSTGRES_PASSWORD must not be empty");
assert.equal(typeof OpenCode.create, "function", "OpenCode SDK failed to load");

const url = new URL("postgresql://127.0.0.1");
url.username = encodeURIComponent(config.username);
url.password = encodeURIComponent(Redacted.value(config.password));
url.port = String(config.port);
url.pathname = `/${encodeURIComponent(config.database)}`;
url.searchParams.set("connect_timeout", "5");

const exporter = new InMemorySpanExporter();
const processor = new SimpleSpanProcessor(exporter);
const runtime = ManagedRuntime.make(
  PgClient.layer({
    ...config,
    host: "127.0.0.1",
    connectTimeout: "5 seconds",
    maxConnections: 2,
  }).pipe(
    Layer.provideMerge(
      NodeSdk.layer(() => ({
        resource: { serviceName: "opencode-orchestrator-stack-check" },
        spanProcessor: processor,
      })),
    ),
  ),
);

DBOS.setConfig({
  name: "opencode-orchestrator-stack-check",
  systemDatabaseUrl: url.href,
  systemDatabaseSchemaName: "stack_check",
  logLevel: "error",
  enableOTLP: false,
});

const workflow = DBOS.registerWorkflow(
  async () =>
    DBOS.runStep(
      () =>
        runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient;
            const rows = yield* sql<{ value: number }>`SELECT 1::integer AS value`;
            assert.equal(rows[0]?.value, 1, "PostgreSQL returned an unexpected result");
            return rows[0].value;
          }).pipe(Effect.withSpan("stack-check.sql"), Effect.timeout("10 seconds")),
        ),
      { name: "effect-sql-query", retriesAllowed: false },
    ),
  { name: "stack-check" },
);

// DBOS may retry persistence indefinitely; this CLI must also bound shutdown.
const deadline = setTimeout(() => {
  console.error("Stack check exceeded its 60-second deadline; terminating the check process.");
  process.exit(1);
}, 60_000);

try {
  await DBOS.launch();
  const handle = await DBOS.startWorkflow(workflow)();
  assert.equal(await handle.getResult(), 1);
  assert.equal((await handle.getStatus())?.status, "SUCCESS");
  await processor.forceFlush();
  assert.ok(
    exporter.getFinishedSpans().some((span) => span.name === "stack-check.sql"),
    "Effect did not export the expected OpenTelemetry span",
  );
  console.log("Passed: Node SDK import, Effect SQL query, DBOS workflow, OpenTelemetry span.");
} finally {
  try {
    try {
      await DBOS.shutdown();
    } finally {
      await runtime.dispose();
    }
  } finally {
    clearTimeout(deadline);
  }
}
