import assert from "node:assert/strict";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Redacted, Schema } from "effect";
import { ClusterWorkflowEngine, SingleRunner } from "effect/cluster";
import { Digest } from "effect/crypto";
import { Activity, Workflow } from "effect/workflow";
import pg from "pg";

const [engine, point, mode] = process.argv.slice(2);
const url = process.env.PROBE_URL;
assert(url?.startsWith("postgresql://postgres:") && new URL(url).hostname === "127.0.0.1");

const client = new pg.Client({ connectionString: url });
await client.connect();

const operation = `op-${point}`;

async function prepare(id) {
  // A repeated completed step must fail visibly rather than hide a fresh run.
  await client.query("insert into intent values ($1)", [id]);
}

async function reconcileSession(id) {
  // The simulated provider has authoritative lookup but no uniqueness on operation.
  const prior = await client.query("select session from provider where op=$1", [id]);
  assert(prior.rowCount <= 1);

  return (
    prior.rows[0]?.session ??
    (await client.query("insert into provider(op) values ($1) returning session", [id])).rows[0]
      .session
  );
}

async function dispatch(id) {
  await client.query("insert into attempts values ($1)", [id]);
  if (mode === "crash" && point === "before") process.exit(71);

  const session = await reconcileSession(id);
  if (mode === "crash" && point === "after") process.exit(72);

  await client.query("insert into receipt values ($1,$2,true)", [id, session]);

  return session;
}

async function runDbos() {
  DBOS.setConfig({
    name: "recovery-probe",
    systemDatabaseUrl: url,
    enableOTLP: false,
    logLevel: "error",
  });

  const workflow = DBOS.registerWorkflow(
    async (id) => {
      await DBOS.runStep(() => prepare(id), { name: "intent", retriesAllowed: false });
      return DBOS.runStep(() => dispatch(id), { name: "dispatch", retriesAllowed: false });
    },
    { name: "probe" },
  );

  await DBOS.launch();

  try {
    const handle = await DBOS.startWorkflow(workflow, { workflowID: operation })(operation);
    const session = await handle.getResult();

    assert.equal((await handle.getStatus()).status, "SUCCESS");

    return session;
  } finally {
    await DBOS.shutdown();
  }
}

function runEffect() {
  const flow = Workflow.make("Probe", {
    payload: { id: Schema.String },
    success: Schema.Number,
    idempotencyKey: ({ id }) => id,
  });

  const definition = flow.toLayer(({ id }) =>
    Effect.gen(function* () {
      yield* Activity.make({ name: "intent", execute: Effect.promise(() => prepare(id)) });
      return yield* Activity.make({
        name: "dispatch",
        success: Schema.Number,
        execute: Effect.promise(() => dispatch(id)),
      });
    }),
  );

  const runtime = definition.pipe(
    Layer.provideMerge(ClusterWorkflowEngine.layer),
    Layer.provide(SingleRunner.layer()),
    Layer.provide([PgClient.layer({ url: Redacted.make(url) }), Digest.layerWebCrypto]),
  );

  return Effect.runPromise(flow.execute({ id: operation }).pipe(Effect.provide(runtime)));
}

try {
  assert.equal(await (engine === "dbos" ? runDbos() : runEffect()), 1);
} finally {
  await client.end();
}
