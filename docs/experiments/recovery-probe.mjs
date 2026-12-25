import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const worker = fileURLToPath(new URL("./recovery-worker.mjs", import.meta.url));

const password = randomUUID();

/** Run Docker with the PostgreSQL password, returning trimmed output or throwing on failure. */
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    env: {
      ...process.env,
      POSTGRES_PASSWORD: password,
    },
  }).trim();

const container = docker(
  "run",
  "--rm",
  "--name",
  `tessera-recovery-postgres-${randomUUID().slice(-12)}`,
  "-d",
  "-e",
  "POSTGRES_PASSWORD",
  "-p",
  "127.0.0.1::5432",
  "postgres:18.7-alpine",
);

/** Run the worker with a 60-second timeout and fail on unexpected exit codes. */
function run(url, engine, point, mode) {
  const child = spawnSync(process.execPath, [worker, engine, point, mode], {
    env: {
      PATH: process.env.PATH,
      PROBE_URL: url,
    },
    encoding: "utf8",
    timeout: 60000,
    killSignal: "SIGKILL",
  });

  const expected = mode === "resume" ? 0 : point === "before" ? 71 : 72;

  if (child.status !== expected) {
    console.error((child.stderr + child.stdout).replaceAll(password, "[redacted]").slice(-1600));

    throw Error(
      `${engine}/${point}/${mode}: ${child.status ?? child.signal}, expected ${expected}`,
    );
  }
}

/** Count an operation's intents, attempts, provider effects, receipts, and pending receipts. */
async function inspect(client, id) {
  const { rows } = await client.query(
    `select
    (select count(*)::int from intent where op=$1) as intents,
    (select count(*)::int from attempts where op=$1) as attempts,
    (select count(*)::int from provider where op=$1) as effects,
    (select count(*)::int from receipt where op=$1) as receipts,
    (select count(*)::int from receipt where op=$1 and pending) as pending`,
    [id],
  );

  return rows[0];
}

/** Predict committed counts on each side of the provider call and after the single restart. */
function expectedRecovery(point, mode) {
  const saved = Number(mode === "resume");

  return {
    intents: 1,
    attempts: 1 + saved,
    effects: point === "after" ? 1 : saved,
    receipts: saved,
    pending: saved,
  };
}

/** A restart must reuse the intent and create neither a second provider session nor a second receipt. */
function expectRecoveryCounts(observed, expected) {
  assert.deepEqual(observed, expected);
}

/** Read the persisted version that determines whether DBOS can resume this execution. */
async function readWorkflowVersion(client, operation) {
  const { rows } = await client.query(
    "select application_version from dbos.workflow_status where workflow_uuid = $1",
    [operation],
  );

  return rows[0]?.application_version;
}

/** A same-build restart can succeed even when an older worker's pending execution is stranded. */
function expectWorkflowVersion(observed, expected) {
  assert.equal(observed, expected);
}

/** Check the committed effects and the DBOS identity after each worker exit. */
async function verifyRecovery(client, engine, point, mode) {
  const operation = `op-${point}`;

  const actual = await inspect(client, operation);

  console.log(engine, point, mode, JSON.stringify(actual));

  expectRecoveryCounts(actual, expectedRecovery(point, mode));

  if (engine === "dbos") {
    const version = await readWorkflowVersion(client, operation);

    // Check the version saved by the original worker independently of the current configuration.
    expectWorkflowVersion(version, "e9db60869427f7862f6ad71c935c966a");
  }
}

/** Create tables for operation intents, dispatch attempts, provider sessions, and receipts. */
async function createRecoveryTables(client) {
  await client.query(`create table intent(op text primary key);
      create table attempts(op text);
      create table provider(op text,session serial primary key);
      create table receipt(op text primary key references intent,session integer references provider,pending boolean)`);
}

/** Verify one engine's crash and resume counts in a database per crash point. */
async function probe(base, engine, point) {
  const database = `${engine}_${point}`;

  docker("exec", container, "createdb", "-U", "postgres", database);

  const url = `${base}/${database}`;

  const client = new pg.Client({
    connectionString: url,
  });

  await client.connect();

  try {
    await createRecoveryTables(client);

    for (const mode of ["crash", "resume"]) {
      run(url, engine, point, mode);

      await verifyRecovery(client, engine, point, mode);
    }
  } finally {
    await client.end();
  }
}

/** Poll PostgreSQL up to 60 times at 250-millisecond intervals without requiring success. */
async function waitForDatabase() {
  for (let i = 0; i < 60; i++) {
    if (
      spawnSync("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"])
        .status === 0
    ) {
      break;
    }

    await delay(250);
  }
}

/** Require a numeric loopback binding before connecting either workflow engine. */
function expectLocalDatabase(observed, expected) {
  assert.match(observed, expected);
}

try {
  const address = docker("port", container, "5432/tcp");

  expectLocalDatabase(address, /^127\.0\.0\.1:\d+$/);

  await waitForDatabase();

  for (const engine of ["dbos", "effect"]) {
    for (const point of ["before", "after"]) {
      await probe(`postgresql://postgres:${password}@${address}`, engine, point);
    }
  }
} finally {
  docker("rm", "-f", "-v", container);
}
