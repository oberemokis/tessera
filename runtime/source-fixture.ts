import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Schema as S } from "effect";

// Synthetic stdio MCP peer. Only its own credential file is supplied by the native configuration.
const [, , credential, audit, mode] = process.argv;
assert(credential && audit && !process.env.OPENCODE_PASSWORD);

const request = S.Struct({
  id: S.Union([S.String, S.Int]),
  method: S.String,
  params: S.optional(S.Record(S.String, S.Unknown)),
});
const invocation = S.Struct({
  name: S.String,
  arguments: S.Struct({ key: S.String, scope: S.String }),
  _meta: S.Struct({ "ai.opencode/sessionID": S.String }),
});

function identity(path: string) {
  const account = readFileSync(path, "utf8");
  if (account !== "fixture-alice" && account !== "fixture-bob") return undefined;

  const name = account.slice("fixture-".length);
  const scope = createHash("sha256")
    .update(JSON.stringify(["issues", name, "T", "v1"]))
    .digest("hex");

  return { name, scope };
}

function definition(name: string) {
  const properties = { key: { type: "string" }, scope: { type: "string" } };

  return {
    name,
    description: name + " synthetic",
    inputSchema: { type: "object", properties, required: ["key", "scope"] },
  };
}

function read(params: unknown, path: string, log: string) {
  const input = S.decodeUnknownSync(invocation)(params);
  const account = identity(path);
  const session = input._meta["ai.opencode/sessionID"];

  appendFileSync(
    log,
    JSON.stringify({
      session,
      tool: input.name,
      account: account?.name,
      key: input.arguments.key,
    }) + "\n",
  );

  if (!account || input.name !== "get_issue" || input.arguments.scope !== account.scope)
    return { isError: true, content: [{ type: "text", text: "Unauthorized" }] };

  const result = input.arguments.key === "T-empty" ? [] : [`private-${account.name}`];
  const text = JSON.stringify({
    scope: account.scope,
    complete: input.arguments.key !== "T-partial",
    result,
  });

  return { content: [{ type: "text", text }] };
}

function reply({ method, params }: typeof request.Type, path: string, log: string) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params?.protocolVersion,
        serverInfo: { name: "synthetic", version: "1" },
        capabilities: { tools: {}, resources: {} },
      };
    case "tools/list": {
      const names = mode === "missing" ? ["save_issue"] : ["get_issue", "save_issue"];

      return { tools: names.map(definition) };
    }
    case "resources/list": {
      const account = identity(path);
      const access = account
        ? [{ name: "current-access", uri: `urn:access:${account.scope}` }]
        : [];

      return { resources: access };
    }
    case "tools/call":
      return read(params, path, log);
    default:
      return {};
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const input: unknown = JSON.parse(line);
  if (!S.is(request)(input)) continue;

  const result = reply(input, credential, audit);

  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }) + "\n");
}
