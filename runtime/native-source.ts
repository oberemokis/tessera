import type { OpenCodeClient } from "@opencode/client";
import { Effect, Schedule, Schema as S } from "effect";
import { denied, type Options, remote } from "./opencode.ts";
import { uncertain } from "./operations.ts";
import { fingerprint, type ReadPlan, researchAgent, SourceFailure } from "./read-profile.ts";

type Session = { session: string; project: string };
type Servers = Awaited<ReturnType<OpenCodeClient["mcp"]["list"]>>;
type Context = Awaited<ReturnType<OpenCodeClient["experimental"]["session"]["contextRaw"]>>;

const serverList = S.Struct({
  location: S.Struct({ directory: S.String }),
  data: S.Array(
    S.Struct({
      name: S.NonEmptyString,
      status: S.Struct({ status: S.NonEmptyString }),
    }),
  ),
});

const definitions = S.Array(
  S.Struct({ name: S.String, description: S.String, inputSchema: S.Json }),
);
const unsafe = new SourceFailure({ reason: "UnsafeProfile" });
const missing = new SourceFailure({ reason: "MissingTool" });
const unauthorized = new SourceFailure({ reason: "Unauthorized" });

const agentPolicy = S.Struct({
  id: S.Literal(researchAgent),
  mode: S.Literals(["primary", "all"]),
  permissions: S.Array(
    S.Struct({
      action: S.NonEmptyString.check(S.isPattern(/^[\w-]*\*?$/u)),
      resource: S.String,
      effect: S.Literals(["allow", "deny", "ask"]),
    }),
  ),
});

function matchesAction(action: string, pattern: string) {
  return pattern.endsWith("*") ? action.startsWith(pattern.slice(0, -1)) : action === pattern;
}

function lastRuleAllows(
  permissions: (typeof agentPolicy.Type)["permissions"],
  action: string,
  ignoreCase: boolean,
) {
  const name = ignoreCase ? action.toLowerCase() : action;
  const rule = permissions.findLast(({ action: pattern }) =>
    matchesAction(name, ignoreCase ? pattern.toLowerCase() : pattern),
  );

  return rule?.resource === "*" && rule.effect === "allow";
}

// Session rules override agent rules. Narrow only an existing allow.
function allowsRead(agent: unknown, action: string) {
  if (!S.is(agentPolicy)(agent)) return false;

  // The remote service may use Windows action matching regardless of the client's OS.
  const { permissions } = agent;
  return lastRuleAllows(permissions, action, false) && lastRuleAllows(permissions, action, true);
}

function connection(servers: Servers, plan: ReadPlan) {
  const matches = servers.data.filter((entry) => entry.name === plan.source.server);
  const status = matches[0]?.status.status;
  if (status === "needs_auth") return unauthorized;
  if (status !== "connected") return new SourceFailure({ reason: "Disconnected" });

  // Native names are flattened; another server must not own the same prefix.
  const collides = servers.data.some(
    ({ name }) =>
      name !== plan.source.server &&
      plan.action.startsWith(`${name.replace(/[^a-zA-Z0-9_-]/gu, "_")}_`),
  );

  return matches.length === 1 && !collides ? undefined : unsafe;
}

function offered(context: Context, plan: ReadPlan) {
  const parts = context.parts.filter((part) => part.slot === "tools");
  const part = parts[0];
  if (!part?.text) return missing;

  if (parts.length !== 1 || part.wire !== "tools.definitions[]" || part.role !== "tools")
    return unsafe;

  const tools: unknown = JSON.parse(part.text);
  if (!S.is(definitions)(tools) || tools.length !== 1) return unsafe;

  const [tool] = tools;
  if (tool?.name !== plan.action || fingerprint(tool) !== plan.source.contract) return missing;

  return undefined;
}

/** Resolve native settings in the assigned directory without reading config or switching connections. */
export function nativeSource(client: OpenCodeClient, options: Options, plan: ReadPlan) {
  const { directory, model } = options;
  const location = { directory };

  // A cold 2.5.1 session builds its tools only after inbox initialization.
  const initialize = (sessionID: string) =>
    remote(async (signal) => {
      const marker = await client.session.prompt(
        { sessionID, text: "Initialize research", resume: false },
        { signal },
      );
      if (marker.sessionID !== sessionID || !marker.id) throw uncertain;

      await client.session.inbox.cancel({ sessionID, inboxID: marker.id }, { signal });
    });

  // On a cold checkout, the tool can appear while OpenCode is still connecting.
  const status = remote(async (signal) => {
    const servers = await client.mcp.list({ location }, { signal });
    if (!S.is(serverList)(servers) || servers.location.directory !== directory) throw uncertain;

    return servers;
  }).pipe(
    Effect.repeat({
      while: (servers) =>
        servers.data.some(
          ({ name, status }) => name === plan.source.server && status.status === "pending",
        ),
      schedule: Schedule.spaced(100),
      times: 10,
    }),
  );

  const identity = Effect.fn(function* () {
    const servers = yield* status;
    const unavailable = connection(servers, plan);
    if (unavailable) return yield* unavailable;

    const failure = yield* remote(async (signal) => {
      const catalog = await client.mcp.resource.catalog({ location }, { signal });
      if (catalog.location.directory !== directory) return unsafe;

      const current = catalog.data.resources.filter(
        ({ server, name }) => server === plan.source.server && name === "current-access",
      );
      if (current.length !== 1) return unauthorized;

      if (current[0]?.uri !== `urn:access:${plan.scope}`)
        return new SourceFailure({ reason: "ChangedAccount" });

      return undefined;
    });
    if (failure) return yield* failure;
  });

  const checkAgent = remote(async (signal) => {
    const agent = await client.agent.get({ agentID: researchAgent, location }, { signal });

    if (agent.location.directory !== directory || !allowsRead(agent.data, plan.action))
      throw denied;
  });

  const verify = Effect.fn(function* (
    { session: sessionID, project }: Session,
    authorize: () => void,
  ) {
    yield* checkAgent;

    const failure = yield* remote(async (signal) => {
      const saved = await client.permission.saved.list({ projectID: project }, { signal });
      if (saved.length !== 0) return unsafe;

      const inbox = await client.session.inbox.list({ sessionID }, { signal });
      if (inbox.length !== 0) return unsafe;

      authorize();
      const context = await client.experimental.session.contextRaw(
        { sessionID, includePrompt: true },
        { signal },
      );
      if (
        context.sessionID !== sessionID ||
        context.source !== "live" ||
        context.model?.id !== model.id ||
        context.model.providerID !== model.providerID
      )
        return unsafe;

      return offered(context, plan);
    });

    yield* identity();
    if (failure) return yield* failure;
  });

  return { initialize, identity, verify };
}
