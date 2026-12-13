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

function complete(response: ServerResponse) {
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
  chunk({ role: "assistant", content: "Done" }, null);
  chunk({}, "stop");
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
  reply: "hold" | "complete" = "hold",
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

  const provider = createServer((request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    request.resume();
    calls++;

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
    writeFileSync(
      join(cwd, "opencode.jsonc"),
      JSON.stringify({
        model: "probe/fixture",
        providers: {
          probe: {
            env: ["PROBE_KEY"],
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${address.port}/v1` },
            models: { fixture: { modelID: "fixture" } },
          },
        },
      }),
    );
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
    await configureWorkspace();

    server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const baseUrl = await serviceUrl(server);
    const options = {
      baseUrl,
      fetch: transport,
      headers,
      directory: cwd,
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
      server.kill("SIGKILL");
      await once(server, "exit");
    }

    provider.closeAllConnections();
    provider.close();

    rmSync(home, { recursive: true, force: true });
  }
}
