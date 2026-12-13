import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const worker = fileURLToPath(new URL("./recovery-worker.mjs", import.meta.url));
const password = randomUUID();

const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    env: { ...process.env, POSTGRES_PASSWORD: password },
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

function run(url, engine, point, mode) {
  const child = spawnSync(process.execPath, [worker, engine, point, mode], {
    env: { PATH: process.env.PATH, PROBE_URL: url },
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

function verifyRecovery(actual, point, mode) {
  const saved = Number(mode === "resume");

  assert.deepEqual(actual, {
    intents: 1,
    attempts: 1 + saved,
    effects: point === "after" ? 1 : saved,
    receipts: saved,
    pending: saved,
  });
}

async function createRecoveryTables(client) {
  await client.query(`create table intent(op text primary key);
      create table attempts(op text);
      create table provider(op text,session serial primary key);
      create table receipt(op text primary key references intent,session integer references provider,pending boolean)`);
}

async function probe(base, engine, point) {
  const database = `${engine}_${point}`;

  docker("exec", container, "createdb", "-U", "postgres", database);
  const url = `${base}/${database}`;

  const client = new pg.Client({ connectionString: url });
  await client.connect();

  try {
    await createRecoveryTables(client);

    for (const mode of ["crash", "resume"]) {
      run(url, engine, point, mode);

      const actual = await inspect(client, `op-${point}`);
      console.log(engine, point, mode, JSON.stringify(actual));

      verifyRecovery(actual, point, mode);
    }
  } finally {
    await client.end();
  }
}

async function waitForDatabase() {
  for (let i = 0; i < 60; i++) {
    if (
      spawnSync("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"])
        .status === 0
    )
      break;

    await delay(250);
  }
}

try {
  const address = docker("port", container, "5432/tcp");
  assert.match(address, /^127\.0\.0\.1:\d+$/);

  await waitForDatabase();

  for (const engine of ["dbos", "effect"]) {
    for (const point of ["before", "after"])
      await probe(`postgresql://postgres:${password}@${address}`, engine, point);
  }
} finally {
  docker("rm", "-f", container);
}
