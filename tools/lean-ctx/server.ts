import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isObject, needsIndex, outsidePolicy, permittedPaths, tools } from "./policy.ts";
import { snapshot } from "./snapshot.ts";

const version = "3.12.25";
const binary = join(homedir(), ".local/bin/lean-ctx");
const methods = new Set(["initialize", "ping", "tools/list", "tools/call"]);

/** Give each process a private authority outside both its workspace and its mutable state. */
function environment(directory: string, root: string, shell: boolean) {
  const authority = join(directory, "workspace.json");
  const workspace = {
    schema: "lean-ctx.workspace/v1",
    id: "tessera",
    revision: 1,
    primary: root,
  };
  writeFileSync(authority, JSON.stringify(workspace), {
    mode: 0o600,
  });

  const state = join(directory, "state");
  mkdirSync(state);
  writeFileSync(
    join(state, "config.toml"),
    `
tools_enabled = ${JSON.stringify([...tools].sort())}
disabled_tools = ["ctx_call", "ctx_session", "ctx_expand"]
tool_surface = "mcp"
path_jail = true
path_jail_scope = "project"
shell_security = "enforce"
[cross_agent]
cross_agent_sync = false
auto_extract = false
[index]
exclude = ${shell ? '["**"]' : "[]"}
respect_gitignore = true
`,
  );

  const env: NodeJS.ProcessEnv = {
    HOME: shell ? homedir() : state,
    LEAN_CTX_ROLE: "coder",
    LEAN_CTX_PROJECT_ROOT: root,
    LEAN_CTX_WORKSPACE_FILE: authority,
    LEAN_CTX_DATA_DIR: state,
    XDG_RUNTIME_DIR: state,
    LEAN_CTX_IO_BOUNDARY_MODE: "enforce",
    LEAN_CTX_RULES_INJECTION: "off",
    DO_NOT_TRACK: "1",
    LEAN_CTX_TELEMETRY: "0",
    __LEAN_CTX_NO_DAEMON: "1",
  };

  for (const key of ["PATH", "USER", "LANG", "SHELL", "TMPDIR"]) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }

  return env;
}

/** Bind one stdio conversation to the current request. Never reuse an index or session. */
function connect(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(binary, ["mcp"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const output = createInterface({
    input: child.stdout,
  });
  const lines = output[Symbol.asyncIterator]();

  /** Unblock a pending read if the server failed to start or closed its input. */
  function disconnect() {
    output.close();
  }

  child.stdin.on("error", disconnect);
  output.on("error", disconnect);
  const exited = once(child, "close").catch(disconnect);

  /** Only request messages carry an ID. */
  function send(method: string, params: object, id?: number) {
    const message = {
      jsonrpc: "2.0",
      method,
      params,
      id,
    };

    child.stdin.write(JSON.stringify(message) + "\n");
  }

  /** Skip asynchronous notifications but reject errors and incomplete replies. */
  async function request(method: string, params: object, id: number) {
    send(method, params, id);

    for (;;) {
      const line = await lines.next();
      if (line.done) {
        throw Error("lean-ctx disconnected");
      }

      const reply: unknown = JSON.parse(line.value);
      if (!isObject(reply)) {
        throw Error("Invalid MCP response");
      }

      if (reply.id !== id) {
        continue;
      }

      if (!isObject(reply.result)) {
        throw Error("Missing MCP result");
      }

      return reply.result;
    }
  }

  /** Enforce the shutdown deadline only after the foreground operation finishes. */
  function kill() {
    child.kill("SIGKILL");
  }

  /** Reap the child before removing its private directories. */
  async function close() {
    child.stdin.end();
    const deadline = setTimeout(kill, 3_000);
    try {
      await exited;
    } finally {
      clearTimeout(deadline);
      output.close();
    }
  }

  return {
    send,
    request,
    close,
  };
}

/** The executable must report the pinned version on every fresh connection. */
function supportedServer(info: unknown) {
  return isObject(info) && info.version === version;
}

/** Only this server version and the negotiated tool protocol may reach OpenCode. */
async function initialize(client: ReturnType<typeof connect>) {
  const hello = await client.request(
    "initialize",
    {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: {
        name: "opencode",
        version: "2",
      },
    },
    1,
  );

  if (!supportedServer(hello.serverInfo)) {
    throw Error("Unsupported lean-ctx version");
  }

  if (typeof hello.protocolVersion !== "string") {
    throw Error("Missing protocol version");
  }

  client.send("notifications/initialized", {});
  return {
    protocolVersion: hello.protocolVersion,
    capabilities: {
      tools: {},
    },
    serverInfo: {
      name: "tessera-lean-ctx",
      version,
    },
  };
}

/** Look up only the names exposed by this launcher, on incoming calls and upstream listings. */
function knownTool(name: unknown): name is string {
  return typeof name === "string" && tools.has(name);
}

/** Require every expected tool exactly once before forwarding its schema. */
function catalog(entries: unknown) {
  if (!Array.isArray(entries)) {
    throw Error("Missing tool catalog");
  }

  const missing = new Set(tools);
  for (const item of entries) {
    if (!isObject(item)) {
      throw Error("Malformed tool");
    }

    if (!knownTool(item.name)) {
      throw Error("Unknown tool");
    }

    if (!missing.delete(item.name)) {
      throw Error("Duplicate tool");
    }
  }

  if (missing.size > 0) {
    throw Error("Incomplete tool catalog");
  }

  return {
    tools: entries,
  };
}

/** Present research results relative to the checkout; shell output already uses the real root. */
function relativeContent(result: Record<string, unknown>, root: string) {
  const { content = [] } = result;
  if (!Array.isArray(content)) {
    throw Error("Invalid tool result");
  }

  for (const block of content) {
    if (!isObject(block)) {
      throw Error("Invalid content block");
    }

    if (block.type !== "text") {
      continue;
    }

    if (typeof block.text !== "string") {
      throw Error("Invalid text block");
    }

    block.text = block.text.replaceAll(root, ".");
  }

  return result;
}

/** Only a foreground shell may use the checkout. Discovery and initialization need no source. */
function workspace(directory: string, tool: string | undefined) {
  if (tool === "ctx_shell") {
    return process.cwd();
  }

  const root = join(directory, "source");
  mkdirSync(root);
  if (tool !== undefined) {
    snapshot(process.cwd(), root);
  }

  return root;
}

/** Execute one authorized operation and release the child on every return path. */
async function upstream(
  directory: string,
  method: string,
  tool?: string,
  args: Record<string, unknown> = {},
) {
  const shell = tool === "ctx_shell";
  const root = workspace(directory, tool);
  const env = environment(directory, root, shell);

  if (needsIndex(tool, args)) {
    execFileSync(binary, ["index", "build", "--root", root], {
      cwd: root,
      env,
      stdio: "ignore",
      timeout: 30_000,
    });
  }

  const client = connect(root, env);
  try {
    const hello = await initialize(client);
    if (method === "initialize") {
      return hello;
    }

    if (method === "tools/list") {
      const result = await client.request("tools/list", {}, 2);
      return catalog(result.tools);
    }

    const result = await client.request(
      "tools/call",
      {
        name: tool,
        arguments: args,
      },
      2,
    );
    return shell ? result : relativeContent(result, root);
  } finally {
    await client.close();
  }
}

/** Policy denials are ordinary MCP tool errors, without request or path details. */
function denied(text: string) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text,
      },
    ],
  };
}

/** Validate the entire call before creating its temporary workspace or starting any process. */
async function dispatch(method: string, params: unknown) {
  if (method === "ping") {
    return {};
  }

  let tool: string | undefined;
  let args: Record<string, unknown> = {};
  if (method === "tools/call") {
    if (!isObject(params)) {
      return denied("Outside workspace");
    }

    const { name, arguments: input = {} } = params;
    if (!knownTool(name)) {
      return denied("Outside workspace");
    }

    if (!permittedPaths(input)) {
      return denied("Outside workspace");
    }

    if (outsidePolicy(input)) {
      return denied("Outside research policy");
    }

    tool = name;
    args = input;
  }

  const directory = mkdtempSync(join(realpathSync(tmpdir()), "tessera-mcp-"));
  try {
    return await upstream(directory, method, tool, args);
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

/** Only local protocol methods may reach the dispatcher. */
function supportedMethod(method: unknown): method is string {
  return typeof method === "string" && methods.has(method);
}

/** Preserve request IDs while keeping child diagnostics and private paths off the wire. */
async function respond(request: Record<string, unknown>) {
  const { id, method, params } = request;
  const envelope = {
    jsonrpc: "2.0",
    id,
  };

  if (!supportedMethod(method)) {
    return {
      ...envelope,
      error: {
        code: -32601,
        message: "Method not available",
      },
    };
  }

  try {
    return {
      ...envelope,
      result: await dispatch(method, params),
    };
  } catch {
    return {
      ...envelope,
      error: {
        code: -32603,
        message: "Scoped lean-ctx operation failed",
      },
    };
  }
}

/** Refuse to serve another project through this checkout's launcher. */
function atCheckoutRoot() {
  const root = realpathSync(process.cwd());
  const checkout = resolve(dirname(realpathSync(import.meta.filename)), "../..");
  return root === checkout && existsSync(join(root, ".git"));
}

/** Notifications have no ID and must not trigger a response or upstream work. */
function expectsReply(value: unknown): value is Record<string, unknown> {
  return isObject(value) && Object.hasOwn(value, "id");
}

/** Serve newline-delimited JSON-RPC serially and ignore client notifications. */
async function main() {
  if (!atCheckoutRoot()) {
    throw Error("Start the Tessera launcher at its checkout root");
  }

  const input = createInterface({
    input: process.stdin,
  });
  for await (const line of input) {
    const request: unknown = JSON.parse(line);
    if (expectsReply(request)) {
      process.stdout.write(JSON.stringify(await respond(request)) + "\n");
    }
  }
}

if (import.meta.main) {
  await main();
}
