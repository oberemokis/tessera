import assert from "node:assert/strict";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Redacted, Schema } from "effect";
import { ClusterWorkflowEngine, SingleRunner } from "effect/cluster";
import { Digest } from "effect/crypto";
import { Activity, Workflow } from "effect/workflow";
import pg from "pg";
import { checkApplication } from "../../scripts/dbos-application.ts";

const [engine, point, mode] = process.argv.slice(2);

const url = process.env.PROBE_URL;

/** Only the local disposable database may be used for crash injection. */
function isProbeDatabase(url) {
  return url?.startsWith("postgresql://postgres:") && new URL(url).hostname === "127.0.0.1";
}

assert(isProbeDatabase(url));

const client = new pg.Client({
  /** Use the same disposable database for intent records and simulated provider state. */
  connectionString: url,
});

await client.connect();

const operation = `op-${point}`;

/** Insert the operation's intent and fail if it already exists. */
async function prepare(id) {
  // A repeated completed step must fail visibly rather than hide a fresh run.
  await client.query("insert into intent values ($1)", [id]);
}

/** A second provider effect for the same operation would invalidate recovery. */
function expectUniqueSession(count, maximum) {
  assert(count <= maximum);
}

/** Reuse the operation's provider session, create one if absent, and fail on duplicates. */
async function reconcileSession(id) {
  // The simulated provider has authoritative lookup but no uniqueness on operation.
  const prior = await client.query("select session from provider where op=$1", [id]);

  expectUniqueSession(prior.rowCount, 1);

  return (
    prior.rows[0]?.session ??
    (await client.query("insert into provider(op) values ($1) returning session", [id])).rows[0]
      .session
  );
}

/** Record the attempt and pending receipt, then return the reconciled provider session ID. */
async function dispatch(id) {
  await client.query("insert into attempts values ($1)", [id]);

  /** Crash mode targets the point before session reconciliation, triggering exit code 71. */
  function shouldCrashBeforeReconciliation() {
    return mode === "crash" && point === "before";
  }

  if (shouldCrashBeforeReconciliation()) {
    process.exit(71);
  }

  const session = await reconcileSession(id);

  /** Crash mode targets the point after session reconciliation, triggering exit code 72. */
  function shouldCrashAfterReconciliation() {
    return mode === "crash" && point === "after";
  }

  if (shouldCrashAfterReconciliation()) {
    process.exit(72);
  }

  await client.query("insert into receipt values ($1,$2,true)", [id, session]);

  return session;
}

/** A returned DBOS result must correspond to a completed workflow. */
function expectWorkflowStatus(observed, expected) {
  assert.equal(observed, expected);
}

/** Run the DBOS workflow, verify success, shut down, and return the session ID. */
async function runDbos() {
  DBOS.setConfig({
    ...checkApplication("recovery-probe", process.env.DBOS__APPVERSION),
    /** Persist DBOS checkpoints in the disposable database. */
    systemDatabaseUrl: url,
    /** Keep telemetry local to the probe. */
    enableOTLP: false,
    /** Report engine errors without routine lifecycle logs. */
    logLevel: "error",
  });

  const workflow = DBOS.registerWorkflow(
    /** Record intent, then dispatch and return the session ID without retrying either step. */
    async function runDbosWorkflowSteps(id) {
      await DBOS.runStep(
        /** Insert the operation's intent and fail on duplicate intent records. */
        function recordDbosIntent() {
          return prepare(id);
        },
        {
          /** Identify the first durable step across restarts. */
          name: "intent",
          /** Surface duplicate inserts on the first failure. */
          retriesAllowed: false,
        },
      );

      return DBOS.runStep(
        /** Dispatch the operation and return its provider session ID. */
        function dispatchDbosOperation() {
          return dispatch(id);
        },
        {
          /** Keep the provider step distinct from the intent step. */
          name: "dispatch",
          /** Exercise crash recovery without an in-process retry. */
          retriesAllowed: false,
        },
      );
    },
    {
      /** Keep the workflow registration stable after the worker restarts. */
      name: "probe",
    },
  );

  await DBOS.launch();

  try {
    const handle = await DBOS.startWorkflow(workflow, {
      /** Reattach to the same execution when restarting this crash point. */
      workflowID: operation,
    })(operation);

    const session = await handle.getResult();

    const status = await handle.getStatus();

    expectWorkflowStatus(status.status, "SUCCESS");

    return session;
  } finally {
    await DBOS.shutdown();
  }
}

/** Run the Effect workflow with PostgreSQL and return the provider session ID. */
function runEffect() {
  const flow = Workflow.make("Probe", {
    /** Carry only the stable operation identifier through replay. */
    payload: {
      /** The same operation ID must reach both intent recording and dispatch. */
      id: Schema.String,
    },
    /** Return the provider's numeric session identifier. */
    success: Schema.Number,

    /** Use the operation ID as the workflow's idempotency key. */
    idempotencyKey: ({ id }) => id,
  });

  const definition = flow.toLayer(
    /** Build a workflow that records intent before dispatching the specified operation. */
    function buildRecoveryWorkflow({ id }) {
      return Effect.gen(
        /** Run the intent activity before dispatch and return the provider session ID. */
        function* runRecoveryActivities() {
          yield* Activity.make({
            /** Journal intent before the first provider dispatch. */
            name: "intent",
            /** Fail if a restarted workflow inserts the intent again. */
            execute: Effect.promise(
              /** Insert the operation's intent and propagate any duplicate insertion error. */
              function recordEffectIntent() {
                return prepare(id);
              },
            ),
          });

          return yield* Activity.make({
            /** Use a separate journal entry for provider interaction. */
            name: "dispatch",
            /** Persist the numeric provider session for replay. */
            success: Schema.Number,
            /** Reconcile any existing provider session before creating one. */
            execute: Effect.promise(
              /** Dispatch the operation and return its provider session ID. */
              function dispatchEffectOperation() {
                return dispatch(id);
              },
            ),
          });
        },
      );
    },
  );

  const runtime = definition.pipe(
    Layer.provideMerge(ClusterWorkflowEngine.layer),
    Layer.provide(SingleRunner.layer()),
    Layer.provide([
      PgClient.layer({
        /** Use the same local checkpoint database without logging its connection string. */
        url: Redacted.make(url),
      }),
      Digest.layerWebCrypto,
    ]),
  );

  return Effect.runPromise(
    flow
      .execute({
        id: operation,
      })
      .pipe(Effect.provide(runtime)),
  );
}

/** Both engines must resolve to the original provider session on restart. */
function expectRecoveredSession(observed, expected) {
  assert.equal(observed, expected);
}

try {
  const session = await (engine === "dbos" ? runDbos() : runEffect());

  expectRecoveredSession(session, 1);
} finally {
  await client.end();
}
