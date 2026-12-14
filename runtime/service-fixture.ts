import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ChildProcess } from "node:child_process";
import type { Options } from "./opencode.ts";

const version = "2.5.1";

type ModelCall = { name: string; arguments: string };

/** Customize only the isolated workspace and the local model endpoint. */
export type Scenario = {
  setup: (home: string, directory: string, model: object) => string;
  respond: (body: string) => ModelCall | undefined;
};

function complete(response: ServerResponse, tool?: ModelCall) {
  const chunk = (delta: object, finish_reason: string | null) => {
    const choices = [{ index: 0, delta, finish_reason }];
    const event = {
      id: "fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture",
      choices,
    };

    response.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  response.writeHead(200, { "content-type": "text/event-stream" });
  if (tool) {
    const call = { index: 0, type: "function", id: "call_1", function: tool };

    chunk({ role: "assistant", tool_calls: [call] }, null);
    chunk({}, "tool_calls");
  } else {
    chunk({ role: "assistant", content: "Done" }, null);
    chunk({}, "stop");
  }

  response.end("data: [DONE]\n\n");
}
type Fixture = {
  finish: () => void;
  options: Options;
  lossy: typeof fetch;
  waitForRequest: () => Promise<void>;
  calls: () => number;
  dropped: () => boolean;
  prompts: () => number;
};
export async function fixture(
  run: (service: Fixture) => Promise<void>,
  reply: "hold" | "complete" | Scenario = "hold",
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tessera-")));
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

  let calls = 0;
  let held: ServerResponse | undefined;

  function finish() {
    assert(held);
    complete(held);
    held = undefined;
  }

  const provider = createServer(async (request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    calls++;

    if (typeof reply === "object") {
      let body = "";
      for await (const chunk of request) body += chunk;

      complete(response, reply.respond(body));
      return;
    }

    request.resume();

    if (reply === "complete") complete(response);
    else held = response;
  });

  async function configureWorkspace() {
    mkdirSync(cwd);

    assert.equal(
      execFileSync("opencode", ["--version"], { env, cwd, encoding: "utf8" }).trim(),
      `opencode v${version}`,
    );

    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");

    const address = provider.address();
    assert(address && typeof address !== "string");
    const config = {
      model: "probe/fixture",
      providers: {
        probe: {
          env: ["PROBE_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${address.port}/v1` },
          models: { fixture: { modelID: "fixture" } },
        },
      },
    };

    if (typeof reply === "object") return reply.setup(home, cwd, config);

    writeFileSync(join(cwd, "opencode.jsonc"), JSON.stringify(config));
    return cwd;
  }

  async function serviceUrl(server: ChildProcess) {
    let log = "";

    for (const stream of [server.stdout, server.stderr])
      stream?.on("data", (chunk) => {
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

  let dropped = false;
  let prompts = 0;

  const transport: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (response.url.endsWith("/prompt")) prompts++;

    return response;
  };
  const lossy: typeof fetch = async (input, init) => {
    const response = await transport(input, init);
    if (response.ok && response.url.includes("/prompt")) {
      await response.arrayBuffer();
      dropped = true;
      throw Error("lost reply");
    }

    return response;
  };

  async function waitForRequest() {
    for (let i = 0; i < 100 && !calls; i++) await delay(100);
    assert.equal(calls, 1);
  }

  let server;

  try {
    const directory = await configureWorkspace();

    server = spawn("opencode", ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
      env,
      cwd: directory,
      stdio: "pipe",
    });

    const baseUrl = await serviceUrl(server);
    const options = {
      baseUrl,
      fetch: transport,
      headers,
      directory,
      workspace: "left",
      model: { id: "fixture", providerID: "probe" },
      allow: () => true,
    };
    await run({
      options,
      finish,
      lossy,
      prompts: () => prompts,
      waitForRequest,
      calls: () => calls,
      dropped: () => dropped,
    });
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const child = server;
      const closed = once(child, "close");
      const force = setTimeout(() => child.kill("SIGKILL"), 3000);

      server.stdin.end();
      await closed;
      clearTimeout(force);
    }

    provider.closeAllConnections();
    provider.close();

    rmSync(home, { recursive: true, force: true });
  }
}
