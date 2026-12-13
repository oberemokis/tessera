import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OpenCode } from "@opencode/client";

const version = "2.5.1";

assert.equal(
  JSON.parse(
    readFileSync(new URL("../../node_modules/@opencode/client/package.json", import.meta.url)),
  ).version,
  version,
);
const home = mkdtempSync(join(tmpdir(), "tessera-"));
const cwd = join(home, "workspace");
const env = {
  OPENCODE_PASSWORD: crypto.randomUUID(),
  HOME: home,
  PATH: process.env.PATH,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state"),
  PROBE_KEY: "fixture",
};

function accepts(capabilities, required) {
  return required.every((key) => capabilities[key] === true);
}

let calls = 0;
let closed = false;

const provider = createServer((request, response) => {
  assert.equal(request.url, "/v1/chat/completions");
  request.resume();
  calls++;

  response.on("close", () => {
    closed = true;
  });
});

async function configureWorkspace() {
  mkdirSync(cwd);

  assert.equal(
    execFileSync("opencode", ["--version"], { env, cwd, encoding: "utf8" }).trim(),
    `opencode v${version}`,
  );

  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");

  writeFileSync(
    join(cwd, "opencode.jsonc"),
    JSON.stringify({
      model: "probe/fixture",
      providers: {
        probe: {
          env: ["PROBE_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${provider.address().port}/v1` },
          models: { fixture: { modelID: "fixture" } },
        },
      },
    }),
  );
}

async function serviceUrl(server) {
  let log = "";

  for (const stream of [server.stdout, server.stderr])
    stream.on("data", (chunk) => {
      log += chunk;
    });

  for (
    let i = 0;
    i < 100 && !log.match(/http:\/\/127\.0\.0\.1:\d+/) && server.exitCode === null;
    i++
  )
    await delay(100);

  const baseUrl = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert(baseUrl);

  return baseUrl;
}

const headers = {
  authorization: "Basic " + Buffer.from("opencode:" + env.OPENCODE_PASSWORD).toString("base64"),
};

const boundedFetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15000) });

async function loseReply(baseUrl, sessionID, metadata) {
  // Drop the acknowledgement at the transport boundary after the real server accepted it.
  let dropped = false;

  const lossy = OpenCode.make({
    baseUrl,
    headers,
    fetch: async (...args) => {
      const response = await boundedFetch(...args);
      assert(response.ok);
      await response.arrayBuffer();

      dropped = true;
      throw Error("lost reply");
    },
  });

  await assert.rejects(lossy.session.prompt({ sessionID, text: "probe", metadata }));
  assert(dropped);

  for (let i = 0; i < 100 && !calls; i++) await delay(100);
  assert.equal(calls, 1);
}

async function verifyReattachment(next, sessionID, metadata) {
  assert.equal((await next.session.get({ sessionID })).id, sessionID);
  assert.equal((await next.session.active())[sessionID]?.type, "running");

  const history = await next.message.list({ sessionID, type: "user" });
  assert.equal(history.data.length, 1);
  assert.deepEqual(history.data[0].metadata, metadata);
}

function verifyHistoryOnlyPolicy() {
  const historyOnly = { load: true };
  assert.equal(accepts(historyOnly, ["load"]), true);
  assert.equal(accepts(historyOnly, ["load", "confirmedCancellation"]), false);
}

async function interrupt(next, sessionID) {
  assert.equal((await next.session.interrupt({ sessionID })).interrupted, true);

  for (let i = 0; i < 100 && (!closed || (await next.session.active())[sessionID]); i++)
    await delay(100);

  assert(closed);
  assert.equal((await next.session.active())[sessionID], undefined);
}

async function readPages(next, sessionID) {
  const messages = [];
  let cursor;

  for (let page = 0; page < 20; page++) {
    const result = await next.message.list({
      sessionID,
      limit: 1,
      ...(cursor ? { cursor } : { order: "asc" }),
    });

    if (!result.data.length) break;
    assert.equal(result.data.length, 1);

    messages.push(result.data[0]);
    cursor = result.cursor.next;

    if (!cursor) break;
  }

  return messages;
}

function verifyHistory(messages) {
  console.log(messages.map((m) => [m.type, m.outcome]));

  assert(messages.length > 1);
  assert.equal(new Set(messages.map((m) => m.id)).size, messages.length);
  assert.equal(messages.filter((m) => m.type === "user").length, 1);

  assert.equal(messages.at(-1).type, "idle");
  assert.equal(messages.at(-1).outcome, "interrupted");
  assert.equal(calls, 1);
}

async function probe(baseUrl) {
  const client = OpenCode.make({ baseUrl, headers, fetch: boundedFetch });

  const session = await client.session.create({
    title: "probe",
    model: { id: "fixture", providerID: "probe" },
  });

  const sessionID = session.id;
  const metadata = { execution: "exec-1", operation: "op-1", attempt: "attempt-1" };

  await loseReply(baseUrl, sessionID, metadata);

  const next = OpenCode.make({ baseUrl, headers, fetch: boundedFetch });
  await verifyReattachment(next, sessionID, metadata);

  verifyHistoryOnlyPolicy();
  await interrupt(next, sessionID);

  verifyHistory(await readPages(next, sessionID));
}

let server;

try {
  await configureWorkspace();

  server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    env,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });

  await probe(await serviceUrl(server));
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL");
    await once(server, "exit");
  }

  provider.closeAllConnections();
  provider.close();

  rmSync(home, { recursive: true, force: true });
}
