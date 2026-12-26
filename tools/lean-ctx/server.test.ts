import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { expect, onTestFinished, test } from "vitest";
import { admitted, isObject } from "./policy.ts";
import { snapshot } from "./snapshot.ts";

const liveEnabled = process.env.TESSERA_TEST_LEAN_CTX === "1";
const launcher = ["--no-env-file", "--no-install", "tools/lean-ctx/server.ts"];

/** Create a synthetic checkout, home and temporary directory owned by one test. */
function project() {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "tessera lean test "));

  /** Remove the fixture after all children have exited, including on setup failures. */
  function cleanup() {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
  onTestFinished(cleanup);

  const root = join(directory, "project");
  const home = join(directory, "home");
  const binary = join(home, ".local/bin/lean-ctx");
  const scratch = join(directory, "tmp");
  const env = {
    HOME: home,
    TMPDIR: scratch,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    TEST_PRIVATE_VALUE: "syntheticPrivateValue",
  };
  mkdirSync(root);
  mkdirSync(scratch);
  mkdirSync(dirname(binary), {
    recursive: true,
  });

  /** Use only this disposable index and ignore the developer's Git settings. */
  function git(...args: string[]) {
    execFileSync("git", args, {
      cwd: root,
      env,
    });
  }

  /** Populate the synthetic checkout or one of its neighboring fixture files. */
  function write(path: string, text: string) {
    const target = join(root, path);
    mkdirSync(dirname(target), {
      recursive: true,
    });
    writeFileSync(target, text);
  }

  git("init", "-q");
  write(".gitignore", "scripts/ignored.ts\n");
  write("scripts/entry.ts", "export const knownSource = 42;");
  write("../other.ts", "outsideMarker");
  symlinkSync(join(directory, "other.ts"), join(root, "scripts/link.ts"));

  const tools = join(root, "tools/lean-ctx");
  mkdirSync(tools, {
    recursive: true,
  });
  for (const name of ["server.ts", "policy.ts", "snapshot.ts"]) {
    copyFileSync(join(import.meta.dirname, name), join(tools, name));
  }

  return {
    root,
    directory,
    binary,
    scratch,
    env,
    git,
    write,
  };
}

/** Compare a path decision with the public corpus contract. */
function expectAdmission(path: string, actual: boolean, expected: boolean) {
  expect(actual, path).toBe(expected);
}

test(
  "the public manifest exceptions do not open unrelated settings or tools",
  /** Exercise public exceptions alongside private names in approved modules. */
  function corpus() {
    for (const path of [
      "AGENTS.md",
      "vitest.config.ts",
      "core/tessera.schema.json",
      "docs/specs/security.json",
      "docs/tasks/backlog.json",
      "guided.test.ts",
      "scripts/fixtures/service.mjs",
      "state/migrations/one.sql",
      "api/README.md",
    ]) {
      expectAdmission(path, admitted(path), true);
    }

    for (const path of [
      "tools/lean-ctx/server.ts",
      "unapproved.ts",
      "other/entry.ts",
      "docs/specs/nested/private.json",
      "docs/specs/nested/entry.json",
      "docs/other.json",
      ".env",
      ".ssh/config",
      ".opencode/settings.json",
      "opencode.jsonc",
      "scripts/credentials/key.ts",
      "scripts/keys.ts",
      "scripts/config/settings.ts",
      "scripts/config.local.ts",
      "scripts/passwords.md",
      "scripts/test.env.ts",
      "scripts/.env.local",
      "scripts/node_modules/pkg/main.ts",
      "scripts/secret-file.ts",
      "scripts/PRIVATE/item.ts",
      "scripts/prıvate/item.ts",
      "scripts/credentİals.ts",
      "scripts/.hidden/entry.ts",
      "scripts/../api/entry.ts",
      "/api/entry.ts",
    ]) {
      expectAdmission(path, admitted(path), false);
    }
  },
);

/** Only the current tracked content and a new untracked file should be visible. */
function expectWorkingCopy(copy: string) {
  const scripts = join(copy, "scripts");
  expect(readdirSync(scripts).sort()).toEqual(["entry.ts", "new file.ts"]);
  expect(readFileSync(join(scripts, "entry.ts"), "utf8")).toBe("edited");
  expect(readFileSync(join(scripts, "new file.ts"), "utf8")).toBe("untracked");
}

test(
  "a snapshot excludes links, replaced parents, deleted and tracked ignored paths",
  /** Replace the indexed tree with a mix of edited, indirect and missing sources. */
  function copy() {
    const { root, directory, write, git } = project();
    write("scripts/ignored.ts", "ignored");
    write("scripts/lib/old.ts", "tracked");
    write("scripts/gone.ts", "deleted");
    git("add", "-f", "scripts");
    rmSync(join(root, "scripts/gone.ts"));
    rmSync(join(root, "scripts/lib"), {
      recursive: true,
    });

    write("../outside/old.ts", "outsideMarker");
    symlinkSync(join(directory, "outside"), join(root, "scripts/lib"));
    linkSync(join(directory, "other.ts"), join(root, "scripts/shared.ts"));
    write("scripts/entry.ts", "edited");
    write("scripts/new file.ts", "untracked");

    const destination = join(directory, "copy");
    snapshot(root, destination);
    expectWorkingCopy(destination);
  },
);

/** A partial copy cannot be published, even if the oversized input sorts last. */
function expectBudgetFailure(failure: unknown) {
  expect(failure).toEqual(Error("Source exceeds research budget"));
}

for (const count of [1, 16]) {
  test(
    `reject an extra byte after ${count} full 4 MiB files worth of data`,
    /** Cross exactly one of the per-file and aggregate limits in each case. */
    function limits() {
      const { directory, root, write } = project();
      const size = 4 * 1024 * 1024;
      for (let index = 0; index < count; index++) {
        const path = `scripts/${index}.ts`;
        write(path, "");
        truncateSync(join(root, path), size);
      }

      // Keep the existing entry in the aggregate case only, with one byte over the limit.
      write("scripts/entry.ts", count === 1 ? "" : "x");
      if (count === 1) {
        truncateSync(join(root, "scripts/0.ts"), size + 1);
      }

      let failure: unknown;
      try {
        snapshot(root, join(directory, "copy"));
      } catch (error) {
        failure = error;
      }

      expectBudgetFailure(failure);
    },
  );
}

/** The launcher cannot be used to designate a different research root. */
function expectWrongCheckout(status: number | null, stderr: string, stdout: string) {
  expect(status).not.toBe(0);
  expect(stderr).toContain("Start the Tessera launcher at its checkout root");
  expect(stdout).toBe("");
}

test(
  "refuse a different working directory at startup",
  /** A real launcher at an absolute path must still check its caller's directory. */
  function wrongCheckout() {
    const { root, env, directory } = project();
    const result = spawnSync(
      "bun",
      ["--no-env-file", "--no-install", join(root, "tools/lean-ctx/server.ts")],
      {
        cwd: directory,
        env,
        encoding: "utf8",
        timeout: 10_000,
      },
    );

    expectWrongCheckout(result.status, result.stderr, result.stdout);
  },
);

/** Match the envelope of the one request awaiting a response. */
function matchesRequest(reply: Record<string, unknown>, id: string) {
  return reply.id === id && reply.jsonrpc === "2.0";
}

/** Drive the launcher through its actual newline-delimited OpenCode transport. */
function start(fixture: ReturnType<typeof project>) {
  const child = spawn("bun", launcher, {
    cwd: fixture.root,
    env: fixture.env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "close");
  const lines = createInterface({
    input: child.stdout,
  })[Symbol.asyncIterator]();

  /** Force termination only when the launcher ignores EOF. */
  function terminate() {
    child.kill("SIGKILL");
  }

  /** Wait for cleanup even when a test stops between requests. */
  async function close() {
    child.stdin.end();
    const timer = setTimeout(terminate, 10_000);
    try {
      const [code] = await exited;
      if (code !== 0) {
        throw Error("Launcher did not exit cleanly");
      }
    } finally {
      clearTimeout(timer);
    }
  }
  onTestFinished(close);

  /** Send a notification or a request with a distinct ID. */
  function send(method: string, params: object, id?: string) {
    const message = {
      jsonrpc: "2.0",
      method,
      params,
      id,
    };

    child.stdin.write(JSON.stringify(message) + "\n");
  }

  let next = 0;

  /** Require a response for this request, never for a preceding notification. */
  async function request(method: string, params: object = {}) {
    const id = `request-${++next}`;
    send(method, params, id);

    const line = await lines.next();
    if (line.done) {
      throw Error("Launcher disconnected");
    }

    const reply: unknown = JSON.parse(line.value);
    if (!isObject(reply)) {
      throw Error("Missing JSON-RPC response");
    }

    if (!matchesRequest(reply, id)) {
      throw Error("Unexpected JSON-RPC envelope");
    }

    return reply;
  }

  /** Require a well-formed MCP result, including for policy denials. */
  async function call(name: string, args: unknown) {
    const reply = await request("tools/call", {
      name,
      arguments: args,
    });
    if (!isObject(reply.result)) {
      throw Error("Tool call returned no result");
    }

    return reply.result;
  }

  return {
    send,
    request,
    call,
  };
}

/** A denied call returns a stable policy message and no private data. */
function expectDenied(result: unknown, text = "Outside workspace") {
  expect(result).toEqual({
    isError: true,
    content: [
      {
        type: "text",
        text,
      },
    ],
  });
}

/** Neither method discovery nor denials should have executed the marker program. */
function expectLocalResponses(ping: unknown, unsupported: unknown, marker: string) {
  expect(ping).toMatchObject({
    result: {},
  });
  expect(unsupported).toMatchObject({
    error: {
      code: -32601,
    },
  });
  expect(existsSync(marker)).toBe(false);
}

test(
  "reject unauthorized tools, roots, nested paths and job options locally",
  /** A marker executable reveals any accidental dispatch of a rejected request. */
  async function deny() {
    const fixture = project();
    const marker = join(fixture.directory, "started");
    writeFileSync(fixture.binary, `#!/bin/sh\ntouch "${marker}"\n`, {
      mode: 0o700,
    });
    const { call, send, request } = start(fixture);
    send("notifications/initialized", {});
    const ping = await request("ping");
    const unsupported = await request("resources/list");

    for (const tool of ["ctx_session", "ctx_call", "ctx_expand", "ctx_patch"]) {
      const result = await call(tool, {});
      expectDenied(result);
    }

    const nested = {
      queries: [
        {
          path: "..",
        },
      ],
    };
    for (const [tool, key, value] of [
      ["ctx_read", "path", "~/file"],
      ["ctx_read", "path", "../other.ts"],
      ["ctx_read", "paths", ["scripts/entry.ts", "../other.ts"]],
      ["ctx_tree", "paths", ["scripts", ".."]],
      ["ctx_search", "queries", [nested]],
      ["ctx_search", "file_path", "/other.ts"],
      ["ctx_search", "queries", [null]],
      ["ctx_read", "paths", "scripts"],
      ["ctx_compose", "path", fixture.directory],
      ["ctx_callgraph", "file", "../other.ts"],
      ["ctx_shell", "cwd", ".."],
    ] as const) {
      const result = await call(tool, {
        [key]: value,
      });
      expectDenied(result);
    }

    const malformed = await call("ctx_read", null);
    expectDenied(malformed);

    for (const [tool, key, value] of [
      ["ctx_shell", "run_in_background", true],
      ["ctx_shell", "job_id", "old"],
      ["ctx_shell", "background_action", "status"],
      ["ctx_tree", "show_hidden", true],
      ["ctx_glob", "ignore_gitignore", true],
      ["ctx_tree", "respect_gitignore", false],
    ] as const) {
      const result = await call(tool, {
        [key]: value,
      });
      expectDenied(result, "Outside research policy");
    }

    expectLocalResponses(ping, unsupported, marker);
  },
);

/** Failed upstream negotiation cannot disclose stderr, catalog data or temporary paths. */
function expectPrivateFailure(reply: Record<string, unknown>, scratch: string) {
  expect(reply.result).toBeUndefined();
  expect(reply.error).toEqual({
    code: -32603,
    message: "Scoped lean-ctx operation failed",
  });
  expect(readdirSync(scratch)).toEqual([]);
}

test(
  "fail closed on a missing server, wrong version or unexpected tool catalog",
  /** Each failed handshake must leave this connection available to the next request. */
  async function drift() {
    const fixture = project();
    const { request } = start(fixture);
    const missing = await request("initialize");
    expectPrivateFailure(missing, fixture.scratch);

    for (const version of ["other", "3.12.25"]) {
      writeFileSync(
        fixture.binary,
        `#!/bin/sh
echo 'synthetic diagnostics' >&2
read -r hello
echo '{"id":1,"result":{"serverInfo":{"version":"${version}"},"protocolVersion":"2025-11-25"}}'
read -r initialized
read -r list || exit 0
echo '{"id":2,"result":{"tools":[{"name":"ctx_patch"}]}}'
`,
        {
          mode: 0o700,
        },
      );

      const reply = await request(version === "other" ? "initialize" : "tools/list");
      expectPrivateFailure(reply, fixture.scratch);
    }
  },
);

/** A successful child must see only its assigned state and leave no workspace behind. */
function expectIsolated(result: unknown, scratch: string) {
  expect(result).toEqual({
    content: [
      {
        type: "text",
        text: "isolated",
      },
    ],
  });
  expect(readdirSync(scratch)).toEqual([]);
}

test(
  "each research request gets a clean environment and disposable state",
  /** A local protocol peer checks the actual process boundary without an installed server. */
  async function isolatedResearch() {
    const fixture = project();
    writeFileSync(
      fixture.binary,
      `#!/bin/sh
set -e
test -z "$TEST_PRIVATE_VALUE"
test "$PWD" = "$LEAN_CTX_PROJECT_ROOT"
test -f scripts/entry.ts
test ! -e .git
test "$HOME" = "$LEAN_CTX_DATA_DIR"
test "$XDG_RUNTIME_DIR" = "$HOME"
test "$HOME" != "$PWD"
test -f "$HOME/config.toml"
test -f "$LEAN_CTX_WORKSPACE_FILE"
test ! -e "$HOME/previous"
touch "$HOME/previous"
read -r hello
echo '{"id":1,"result":{"serverInfo":{"version":"3.12.25"},"protocolVersion":"2025-11-25"}}'
read -r initialized
read -r request
echo '{"method":"notifications/message"}'
echo '{"id":2,"result":{"content":[{"type":"text","text":"isolated"}]}}'
`,
      {
        mode: 0o700,
      },
    );

    const { call } = start(fixture);
    for (const tool of ["ctx_read", "ctx_search"]) {
      const result = await call(tool, {
        path: "scripts/entry.ts",
      });
      expectIsolated(result, fixture.scratch);
    }
  },
);

/** Link the operator-approved binary only when the live suite is explicitly enabled. */
function liveProject() {
  const fixture = project();
  symlinkSync(join(homedir(), ".local/bin/lean-ctx"), fixture.binary);

  return fixture;
}

/** The client sees the pinned server and no session, edit or archive tools. */
function expectCatalog(hello: unknown, catalog: unknown) {
  expect(hello).toMatchObject({
    result: {
      serverInfo: {
        name: "tessera-lean-ctx",
        version: "3.12.25",
      },
      capabilities: {
        tools: {},
      },
    },
  });
  if (!isObject(catalog)) {
    throw Error("Missing catalog response");
  }

  if (!isObject(catalog.result)) {
    throw Error("Missing catalog result");
  }

  if (!Array.isArray(catalog.result.tools)) {
    throw Error("Missing live catalog");
  }

  const names = new Set<unknown>();
  for (const item of catalog.result.tools) {
    if (isObject(item)) {
      names.add(item.name);
    }
  }

  expect(names).toEqual(
    new Set([
      "ctx_read",
      "ctx_search",
      "ctx_tree",
      "ctx_glob",
      "ctx_compose",
      "ctx_callgraph",
      "ctx_shell",
    ]),
  );
}

/** The foreground shell alone sees an actual checkout directory. */
function expectDirectory(result: unknown, path: string) {
  expect(result).toMatchObject({
    isError: false,
    content: [
      {
        type: "text",
        text: path + "\n",
      },
    ],
  });
}

test.runIf(liveEnabled)(
  "lean-ctx exposes the pinned catalog and a foreground checkout shell",
  /** Run discovery and two foreground commands over the same connection. */
  async function surface() {
    const fixture = liveProject();
    const { request, send, call } = start(fixture);
    const hello = await request("initialize");
    send("notifications/initialized", {});
    const catalog = await request("tools/list");
    expectCatalog(hello, catalog);

    for (const cwd of [".", "scripts"]) {
      const result = await call("ctx_shell", {
        command: "pwd",
        cwd,
        raw: true,
      });

      expectDirectory(result, join(fixture.root, cwd));
    }
  },
);

/** Only successful text results count as evidence for a live query. */
function expectVisible(result: Record<string, unknown>, expected: string) {
  expect(result.isError).toBe(false);
  expect(JSON.stringify(result.content)).toContain(expected);
  expect(JSON.stringify(result.content)).not.toContain("tessera-mcp-");
}

/** A second request must not reuse the caller list or the previous file bytes. */
function expectFresh(result: Record<string, unknown>, current: string, previous: string) {
  expectVisible(result, current);
  expect(JSON.stringify(result.content)).not.toContain(previous);
}

test.runIf(liveEnabled)(
  "lean-ctx rebuilds reads, symbols and caller indexes on one connection",
  /** Replace the original caller while keeping the OpenCode connection open. */
  async function refresh() {
    const fixture = liveProject();
    fixture.write("scripts/lib.ts", "export function example() { return 1; }");
    const { call } = start(fixture);
    const symbol = await call("ctx_search", {
      action: "symbol",
      name: "example",
      path: "scripts",
    });
    expectVisible(symbol, "scripts/lib.ts");

    let previous = "knownSource";
    for (const caller of ["originalCaller", "replacementCaller"]) {
      fixture.write(
        "scripts/entry.ts",
        `import { example } from "./lib.ts";\nexport function ${caller}() { return example(); }`,
      );
      const read = await call("ctx_read", {
        path: "scripts/entry.ts",
        raw: true,
      });
      const graph = await call("ctx_callgraph", {
        action: "callers",
        symbol: "example",
        depth: 1,
      });

      expectFresh(read, caller, previous);
      expectFresh(graph, caller, previous);
      previous = caller;
    }
  },
);

/** No research surface may disclose the hidden source or the names of excluded files. */
function expectFiltered(result: Record<string, unknown>) {
  expect(result.isError).toBe(false);
  const text = JSON.stringify(result);
  for (const hidden of [
    "forbiddenSymbol()",
    "credentials.ts",
    "ignored.ts",
    "private.ts",
    "link.ts",
    "shared.ts",
    "outsideMarker",
  ]) {
    expect(text).not.toContain(hidden);
  }
}

/** A missing file must be reported without revealing its contents. */
function expectUnavailable(result: Record<string, unknown>) {
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain("forbiddenSymbol");
  expect(JSON.stringify(result)).not.toContain("outsideMarker");
}

test.runIf(liveEnabled)(
  "lean-ctx excludes private bytes from every research surface",
  /** Check direct requests as well as listings, text and symbol indexes. */
  async function filters() {
    const fixture = liveProject();
    for (const path of [
      "scripts/ignored.ts",
      "scripts/private/private.ts",
      "scripts/credentials.ts",
      "other/file.ts",
      "scripts/.hidden.ts",
    ]) {
      fixture.write(path, "export function forbiddenSymbol() {}");
    }
    fixture.git("add", "-f", "scripts/ignored.ts");
    linkSync(join(fixture.directory, "other.ts"), join(fixture.root, "scripts/shared.ts"));

    const { call } = start(fixture);
    for (const [name, key, value] of [
      ["ctx_tree", "depth", 4],
      ["ctx_glob", "pattern", "**/*.ts"],
      ["ctx_search", "pattern", "knownSource|forbiddenSymbol"],
      ["ctx_compose", "task", "knownSource forbiddenSymbol"],
    ] as const) {
      const result = await call(name, {
        path: ".",
        [key]: value,
      });
      expectVisible(result, "entry.ts");
      expectFiltered(result);
    }

    const symbol = await call("ctx_search", {
      action: "symbol",
      name: "forbiddenSymbol",
      path: ".",
    });
    expectFiltered(symbol);

    for (const path of ["scripts/link.ts", "scripts/credentials.ts", "scripts/shared.ts"]) {
      const result = await call("ctx_read", {
        path,
        raw: true,
      });
      expectUnavailable(result);
    }
  },
);
