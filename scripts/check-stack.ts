import assert from "node:assert/strict";
import { DBOS } from "@dbos-inc/dbos-sdk";
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { PgClient } from "@effect/sql-pg";
import { OpenCode } from "@opencode/sdk";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { Config, ConfigProvider, Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { hasTrustedLaunch } from "../launch.ts";
import { checkApplication } from "./dbos-application.ts";
import { checkQuery, runStackCheck } from "./stack-check.ts";

/** Parse all required environment values before creating any runtime resources. */
function readSettings() {
  const settings = Config.all({
    /** Local PostgreSQL role shared by the client and the workflow worker. */
    username: Config.String("POSTGRES_USER"),
    /** Local database that holds the dedicated stack check schema. */
    database: Config.String("POSTGRES_DB"),
    /** TCP port forwarded to the local database. */
    port: Config.Port("POSTGRES_PORT"),
    /** Keep credentials redacted until constructing the DBOS connection URL. */
    password: Config.Redacted("POSTGRES_PASSWORD"),
  });

  return Effect.runPromise(settings.parse(ConfigProvider.fromEnvRecord(process.env)));
}

/** Connection settings after the environment has passed validation. */
type Settings = Awaited<ReturnType<typeof readSettings>>;

/**
 * Encode each URL component independently so reserved characters cannot change the destination.
 * @param settings Validated credentials, local port and exact database name.
 * @returns A loopback PostgreSQL URL with a five-second connection deadline.
 */
function systemDatabaseUrl(settings: Settings) {
  const url = new URL("postgresql://127.0.0.1");

  url.username = encodeURIComponent(settings.username);

  url.password = encodeURIComponent(Redacted.value(settings.password));

  url.port = String(settings.port);

  url.pathname = `/${encodeURIComponent(settings.database)}`;

  url.searchParams.set("connect_timeout", "5");

  return url.href;
}

/** Bind the query, telemetry and cleanup to the same runtime for this invocation. */
function createCheck(config: Settings, databaseUrl: string) {
  const exporter = new InMemorySpanExporter();

  const processor = new SimpleSpanProcessor({
    exporter,
  });

  /** Attach the check's span processor only to the local SDK layer. */
  function telemetry() {
    return {
      resource: {
        serviceName: "tessera-stack-check",
      },
      spanProcessor: processor,
    };
  }

  const client = PgClient.layer({
    ...config,
    host: "127.0.0.1",
    connectTimeout: "5 seconds",
    maxConnections: 2,
  });

  const runtime = ManagedRuntime.make(client.pipe(Layer.provideMerge(NodeSdk.layer(telemetry))));

  DBOS.setConfig({
    ...checkApplication("tessera-stack-check", process.env.DBOS__APPVERSION),
    systemDatabaseUrl: databaseUrl,
    systemDatabaseSchemaName: "stack_check",
    logLevel: "error",
    enableOTLP: false,
  });

  /** Run the SQL probe inside the managed runtime owned by this check. */
  function queryPostgres() {
    const query = Effect.gen(
      /** Acquire a client in the step's scope and return its rows unchanged. */
      function* probe() {
        const sql = yield* PgClient.PgClient;

        return yield* sql<{
          /** Sentinel returned by the connectivity probe. */
          value: number;
        }>`SELECT 1::integer AS value`;
      },
    );

    return runtime.runPromise(checkQuery(query));
  }

  /** Surface the first SQL failure instead of retrying against a damaged stack. */
  async function checkStep() {
    return DBOS.runStep(queryPostgres, {
      name: "effect-sql-query",
      retriesAllowed: false,
    });
  }

  const workflow = DBOS.registerWorkflow(checkStep, {
    name: "stack-check",
  });

  /** Match the SQL span rather than any incidental SDK activity. */
  function querySpan(span: ReturnType<typeof exporter.getFinishedSpans>[number]) {
    return span.name === "stack-check.sql";
  }

  /** The exporter must contain the specific SQL trace after flushing. */
  function expectExportedQuery(observed: boolean, expected: boolean) {
    assert.ok(observed === expected, "Effect did not export the expected OpenTelemetry span");
  }

  /** Flush the processor before inspecting the in-memory exporter. */
  async function checkTelemetry() {
    await processor.forceFlush();

    /** Check the exported batch for the expected query span. */
    function hasQuerySpan() {
      return exporter.getFinishedSpans().some(querySpan);
    }

    expectExportedQuery(hasQuerySpan(), true);
  }

  /** The workflow result must carry the SQL sentinel rather than a different completed value. */
  function expectWorkflowResult(observed: unknown, expected: number) {
    assert.equal(observed, expected);
  }

  /** A returned value alone cannot confirm durable workflow success. */
  function expectWorkflowStatus(observed: unknown, expected: string) {
    assert.equal(observed, expected);
  }

  /** Confirm the value, durable status and exported span after launching DBOS. */
  async function checkWorkflow() {
    await DBOS.launch();

    const handle = await DBOS.startWorkflow(workflow)();

    const result = await handle.getResult();

    expectWorkflowResult(result, 1);

    const status = await handle.getStatus();

    expectWorkflowStatus(status?.status, "SUCCESS");

    await checkTelemetry();
  }

  /** Stop the worker while its query runtime is still available. */
  function shutdown() {
    return DBOS.shutdown();
  }

  /** Release SQL and tracing resources after the worker stops. */
  function dispose() {
    return runtime.dispose();
  }

  return {
    check: checkWorkflow,
    shutdown,
    dispose,
  };
}

/** Reject an empty database password without including its contents in diagnostics. */
function requirePassword(password: string) {
  assert.notEqual(password, "", "POSTGRES_PASSWORD must not be empty");
}

/** The SDK must expose its client factory before the stack can be exercised. */
function expectClientFactory(observed: string, expected: string) {
  assert.equal(observed, expected, "OpenCode SDK failed to load");
}

// A foreign `.env` could name another server, and it would receive the database password.
if (!hasTrustedLaunch()) {
  console.error("Tessera stack check refused an untrusted launch.");
  process.exit(1);
}

const config = await readSettings();

requirePassword(Redacted.value(config.password));

expectClientFactory(typeof OpenCode.create, "function");

await runStackCheck(createCheck(config, systemDatabaseUrl(config)));

console.log("Passed: OpenCode SDK import, Effect SQL query, DBOS workflow, OpenTelemetry span.");
