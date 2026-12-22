import assert from "node:assert/strict";
import { accessUri, scopeId } from "./read-profile.ts";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Schema as S } from "effect";

// Synthetic stdio MCP peer. Only its own credential file is supplied by the native configuration.
const [, , credential, audit, mode] = process.argv;

/** Reject an inherited service credential before processing any MCP messages. */
function isolatedSource() {
  return !process.env.OPENCODE_PASSWORD;
}

/** Require explicit fixture files before accepting any requests on standard input. */
function requireSourceFiles(credentialPath: typeof credential, auditPath: typeof audit) {
  assert(credentialPath);

  assert(auditPath);

  return {
    credentialPath,
    auditPath,
  };
}

const files = requireSourceFiles(credential, audit);

/** Reject any inherited password without including the value in an assertion failure. */
function expectSourceIsolation(observed: boolean, expected: boolean) {
  assert.equal(observed, expected);
}

// Passing the service password to a peer would invalidate the isolation check.
expectSourceIsolation(isolatedSource(), true);

/** Supply a request identifier, method name, and optional named parameters. */
const request = S.Struct({
  /** Identify the request with text or an integer. */
  id: S.Union([
    /** Use a text identifier to distinguish this request. */
    S.String,
    /** Use an integer identifier to distinguish this request. */
    S.Int,
  ]),

  /** Name the method the fixture should invoke. */
  method: S.String,

  /** Optionally supply named parameters with values of any kind. */
  params: S.optional(S.Record(S.String, S.Unknown)),
});

/** Supply a tool name, issue key, access scope, and OpenCode session identifier. */
const invocation = S.Struct({
  /** Name the tool the caller wants to invoke. */
  name: S.String,

  /** Provide both the issue key and access scope as text. */
  arguments: S.Struct({
    /** Identify the requested issue by its text key. */
    key: S.String,
    /** Supply the access scope the fixture compares with the account's scope. */
    scope: S.String,
  }),

  /** Include invocation metadata that identifies the calling OpenCode session. */
  _meta: S.Struct({
    /** Supply the OpenCode session identifier for the audit log. */
    "ai.opencode/sessionID": S.String,
  }),
});

/** Return the account name and hashed issue scope only for recognized credentials. */
function identity(path: string) {
  const account = readFileSync(path, "utf8");

  /** The file contents match neither Alice's nor Bob's fixture credential. */
  function isUnrecognizedFixtureCredential() {
    return account !== "fixture-alice" && account !== "fixture-bob";
  }

  if (isUnrecognizedFixtureCredential()) {
    return undefined;
  }

  const name = account.slice("fixture-".length);

  const scope = scopeId({
    instance: "issues",
    account: name,
    project: "T",
    revision: "v1",
  });

  return {
    name,
    scope,
  };
}

/** Describe a synthetic tool requiring an issue key and scope as text. */
function definition(name: string) {
  /** Describe the selectors accepted by the synthetic issue source. */
  const properties = {
    /** Identify the issue to read. */
    key: {
      /** Accept a text key. */
      type: "string",
    },
    /** Bind the request to the active account and project. */
    scope: {
      /** Accept a text digest. */
      type: "string",
    },
  };

  return {
    /** Advertise the server-local tool name. */
    name,
    /** Include the advertised name in the synthetic description. */
    description: name + " synthetic",
    /** Publish the input contract used during tool discovery. */
    inputSchema: {
      /** Require a JSON object for each invocation. */
      type: "object",
      /** Expose the key and scope selectors. */
      properties,
      /** Require both selectors for each invocation. */
      required: ["key", "scope"],
    },
  };
}

/** Reject an unscoped read without revealing the active account. */
function unauthorizedRead() {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Unauthorized",
      },
    ],
  };
}

/** Return one text block with the complete encoded tool response. */
function readResult(text: string) {
  return {
    content: [
      {
        type: "text",
        text,
      },
    ],
  };
}

/** Audit decoded calls, reject unauthorized reads, and return scoped results with completeness information. */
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

  if (!account) {
    return unauthorizedRead();
  }

  /** Accept only an issue read bound to the peer's current account. */
  function isAuthorizedRead(scope: string) {
    return input.name === "get_issue" && input.arguments.scope === scope;
  }

  if (!isAuthorizedRead(account.scope)) {
    return unauthorizedRead();
  }

  const result = input.arguments.key === "T-empty" ? [] : [`private-${account.name}`];

  const text = JSON.stringify({
    scope: account.scope,
    complete: input.arguments.key !== "T-partial",
    result,
  });

  return readResult(text);
}

/** Advertise only tools and resources using the client's protocol version. */
function initialization(protocolVersion: unknown) {
  return {
    protocolVersion,
    serverInfo: {
      name: "synthetic",
      version: "1",
    },
    capabilities: {
      tools: {},
      resources: {},
    },
  };
}

/** Omit the read tool when testing a missing capability. */
function availableTools() {
  const names = mode === "missing" ? ["save_issue"] : ["get_issue", "save_issue"];

  /** Advertise schemas for the selected fixture tools. */
  function toolDefinitions() {
    return names.map(definition);
  }

  return {
    tools: toolDefinitions(),
  };
}

/** Keep the access catalogue empty for an unrecognized credential. */
function emptyCatalog() {
  return {
    resources: [],
  };
}

/** Advertise one access record for the authenticated account. */
function scopedCatalog(scope: string) {
  return {
    resources: [
      {
        name: "current-access",
        uri: accessUri(scope),
      },
    ],
  };
}

/** Re-read the current credential before selecting the resource catalogue. */
function availableResources(path: string) {
  const account = identity(path);
  return account ? scopedCatalog(account.scope) : emptyCatalog();
}

/** Acknowledge other fixture methods without sending a payload. */
function emptyResponse() {
  return {};
}

/** Answer initialization requests, list available tools, and advertise access for recognized accounts. */
function reply({ method, params }: typeof request.Type, path: string, log: string) {
  switch (method) {
    case "initialize":
      return initialization(params?.protocolVersion);
    case "tools/list":
      return availableTools();
    case "resources/list":
      return availableResources(path);
    case "tools/call":
      return read(params, path, log);
    default:
      return emptyResponse();
  }
}

for await (const line of createInterface({
  input: process.stdin,
})) {
  const input: unknown = JSON.parse(line);
  if (!S.is(request)(input)) {
    continue;
  }

  const result = reply(input, files.credentialPath, files.auditPath);

  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: input.id,
      result,
    }) + "\n",
  );
}
