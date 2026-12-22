import type { OpenCodeClient } from "@opencode/client";
import { Effect, Schedule, Schema as S } from "effect";
import { identity } from "effect/Function";
import { toLowerCase } from "effect/String";

import { denied, type GuardedRead, type Options, remote } from "./opencode.ts";
import { uncertain } from "./operations.ts";
import {
  accessUri,
  fingerprint,
  type ReadPlan,
  researchAgent,
  SourceFailure,
} from "./read-profile.ts";

/** Callers supply the session ID and its project ID. */
type Session = {
  /** The session ID selects the inbox and live context. */
  session: string;
  /** The project ID selects saved permissions for verification. */
  project: string;
};

/** OpenCode returns the directory and its MCP server entries. */
type Servers = Awaited<ReturnType<OpenCodeClient["mcp"]["list"]>>;

/** OpenCode returns raw session context with its source, parts, and available model details. */
type Context = Awaited<ReturnType<OpenCodeClient["experimental"]["session"]["contextRaw"]>>;

/** Each server listing specifies a directory and named servers with connection statuses. */
const serverList = S.Struct({
  /** The location identifies which directory the server listing describes. */
  location: S.Struct({
    /** The directory string identifies where the server listing applies. */
    directory: S.String,
  }),

  /** The list pairs each server name with its connection status. */
  data: S.Array(
    S.Struct({
      /** Each server supplies a nonempty name for source matching. */
      name: S.NonEmptyString,

      /** Each server entry includes a status object describing its connection. */
      status: S.Struct({
        /** A nonempty string reports the server's connection state. */
        status: S.NonEmptyString,
      }),
    }),
  ),
});

/** Each tool definition provides a name, description, and JSON input schema. */
const definitions = S.Array(
  S.Struct({
    /** The tool name identifies the action the session offers. */
    name: S.String,
    /** Each tool supplies a text description of its purpose. */
    description: S.String,
    /** Each tool supplies its input schema as a JSON value. */
    inputSchema: S.Json,
  }),
);

const unsafe = new SourceFailure({
  reason: "UnsafeProfile",
});

const missing = new SourceFailure({
  reason: "MissingTool",
});

const unauthorized = new SourceFailure({
  reason: "Unauthorized",
});

/** The research agent policy specifies its identity, mode, and ordered permission rules. */
const agentPolicy = S.Struct({
  /** The policy must identify the designated research agent. */
  id: S.Literal(researchAgent),

  /** The policy selects either primary mode or all operating modes. */
  mode: S.Literals([
    /** Primary mode limits the research agent to the primary role. */
    "primary",
    /** The research agent can operate in every mode, including primary. */
    "all",
  ]),

  /** Callers supply ordered rules linking action patterns, resources, and permission decisions. */
  permissions: S.Array(
    S.Struct({
      /** Nonempty patterns allow ASCII letters, digits, underscores, hyphens, and an optional trailing asterisk. */
      action: S.NonEmptyString.check(S.isPattern(/^[\w-]*\*?$/u)),

      /** A resource string specifies which resources the rule covers. */
      resource: S.String,

      /** Each rule can allow access, deny access, or ask for approval. */
      effect: S.Literals([
        /** The rule permits the action on matching resources. */
        "allow",
        /** The rule blocks the action on matching resources. */
        "deny",
        /** The rule requests approval rather than granting automatic access. */
        "ask",
      ]),
    }),
  ),
});

/** Match actions exactly unless a trailing wildcard specifies a prefix. */
function matchesAction(action: string, pattern: string) {
  return pattern.endsWith("*") ? action.startsWith(pattern.slice(0, -1)) : action === pattern;
}

/** Test whether the last matching action rule allows access to every resource. */
function lastRuleAllows(
  permissions: (typeof agentPolicy.Type)["permissions"],
  action: string,
  normalize: (name: string) => string,
) {
  const name = normalize(action);

  /** Apply the same spelling rules to the action and each pattern. */
  function matchesActionPattern({ action: pattern }: NonNullable<typeof permissions>[number]) {
    return matchesAction(name, normalize(pattern));
  }

  /** Find the last permission rule whose pattern matches the action. */
  function findLastActionRule() {
    return permissions.findLast(matchesActionPattern);
  }

  const rule = findLastActionRule();

  return rule?.resource === "*" && rule.effect === "allow";
}

// Session rules override agent rules. Narrow only an existing allow.

/** Require valid agent rules granting unrestricted reads under both case-sensitive and case-insensitive matching. */
function allowsRead(agent: unknown, action: string) {
  if (!S.is(agentPolicy)(agent)) {
    return false;
  }

  // The remote service may use Windows action matching regardless of the client's OS.
  const { permissions } = agent;

  return (
    lastRuleAllows(permissions, action, identity) &&
    lastRuleAllows(permissions, action, toLowerCase)
  );
}

/** Require one connected source server without prefix conflicts and distinguish authentication failures. */
function connection(servers: Servers, plan: ReadPlan) {
  /** Return true when this entry names the planned source server. */
  function matchesSourceServer(entry: NonNullable<typeof servers.data>[number]) {
    return entry.name === plan.source.server;
  }

  /** Collect all server entries whose names match the planned source server. */
  function findSourceServers() {
    return servers.data.filter(matchesSourceServer);
  }

  const matches = findSourceServers();

  const status = matches[0]?.status.status;
  if (status === "needs_auth") {
    return unauthorized;
  }

  if (status !== "connected") {
    return new SourceFailure({
      reason: "Disconnected",
    });
  }

  // Native names are flattened; another server must not own the same prefix.

  /** Return true if the action begins with another server's normalized name plus an underscore. */
  function claimsActionPrefix({ name }: NonNullable<typeof servers.data>[number]) {
    return (
      name !== plan.source.server &&
      plan.action.startsWith(`${name.replace(/[^a-zA-Z0-9_-]/gu, "_")}_`)
    );
  }

  /** Detect whether the action starts with another server's normalized prefix. */
  function detectCompetingServerPrefix() {
    return servers.data.some(claimsActionPrefix);
  }

  const collides = detectCompetingServerPrefix();

  /** Exactly one server matches the source and no other server claims the action prefix. */
  function hasSingleUncontestedSource() {
    return matches.length === 1 && !collides;
  }

  return hasSingleUncontestedSource() ? undefined : unsafe;
}

/** Reject malformed definitions as unsafe; report an absent or changed planned tool as missing. */
function matchTool(text: string, plan: ReadPlan) {
  const tools: unknown = JSON.parse(text);

  if (!S.is(definitions)(tools)) {
    return unsafe;
  }

  if (tools.length !== 1) {
    return unsafe;
  }

  const [tool] = tools;

  /** The tool's name or contract fingerprint differs from the read plan. */
  function mismatchesToolNameOrContract() {
    return tool?.name !== plan.action || fingerprint(tool) !== plan.source.contract;
  }

  if (mismatchesToolNameOrContract()) {
    return missing;
  }

  return undefined;
}

/** Validate one tool against the planned action and contract; malformed JSON raises an error. */
function offered(context: Context, plan: ReadPlan) {
  /** Return true when this context part occupies the tools slot. */
  function occupiesToolsSlot(part: NonNullable<typeof context.parts>[number]) {
    return part.slot === "tools";
  }

  /** Collect session context parts assigned to the tools slot. */
  function collectToolParts() {
    return context.parts.filter(occupiesToolsSlot);
  }

  const parts = collectToolParts();

  const part = parts[0];
  if (!part?.text) {
    return missing;
  }

  /** The tool part count differs from one, or the format or role is wrong. */
  const hasInvalidToolSlotLayout = () =>
    parts.length !== 1 || part.wire !== "tools.definitions[]" || part.role !== "tools";

  if (hasInvalidToolSlotLayout()) {
    return unsafe;
  }

  return matchTool(part.text, plan);
}

/** Resolve native settings in the assigned directory without reading config or switching connections. */
export function nativeSource(client: OpenCodeClient, options: Options, plan: ReadPlan) {
  const { directory, model } = options;

  const location = {
    directory,
  };

  // A cold 2.5.1 session builds its tools only after inbox initialization.

  /** Initialize session tools by sending a research prompt and cancelling its inbox entry. */
  const initialize = (sessionID: string, whileAllowed: GuardedRead) =>
    remote(
      /** Send a prompt without resuming, validate its receipt, then cancel the inbox entry. */
      async function primeSessionInbox(signal) {
        /** Leave a marker in the inbox without starting a model turn. */
        function leaveMarker() {
          return client.session.prompt(
            {
              sessionID,
              text: "Initialize research",
              resume: false,
            },
            {
              signal,
            },
          );
        }

        const marker = await whileAllowed(leaveMarker);

        /** The prompt receipt identifies another session or lacks an inbox ID. */
        function hasInvalidPromptReceipt() {
          return marker.sessionID !== sessionID || !marker.id;
        }

        if (hasInvalidPromptReceipt()) {
          throw uncertain;
        }

        /** Remove only the marker identified by the receipt. */
        function removeMarker() {
          return client.session.inbox.cancel(
            {
              sessionID,
              inboxID: marker.id,
            },
            {
              signal,
            },
          );
        }

        // A marker left behind by a revoked grant keeps the operation blocked. Never resend it.
        await whileAllowed(removeMarker);
      },
    );

  /** Retry only while the intended source is still connecting. */
  function awaitingSource(servers: Servers) {
    /** Ignore pending connections for other servers in the same directory. */
    function isPendingSourceServer({ name, status }: Servers["data"][number]) {
      return name === plan.source.server && status.status === "pending";
    }

    return servers.data.some(isPendingSourceServer);
  }

  // On a cold checkout, the tool can appear while OpenCode is still connecting.

  /** Poll server statuses until the source connects, asking for access before every attempt. */
  const status = (whileAllowed: GuardedRead) =>
    remote(
      /** Fetch server statuses and signal uncertainty for malformed listings or directory mismatches. */
      async function fetchDirectoryServers(signal) {
        /** Request the servers configured for the assigned directory. */
        function requestServers() {
          return client.mcp.list(
            {
              location,
            },
            {
              signal,
            },
          );
        }

        const servers = await whileAllowed(requestServers);

        /** The server listing fails validation or names a different directory. */
        function hasInvalidOrForeignListing() {
          return !S.is(serverList)(servers) || servers.location.directory !== directory;
        }

        if (hasInvalidOrForeignListing()) {
          throw uncertain;
        }

        return servers;
      },
    ).pipe(
      Effect.repeat({
        while: awaitingSource,
        schedule: Schedule.spaced(100),
        times: 10,
      }),
    );

  /** Verify the source connection and current access scope, distinguishing account changes from authorization failures. */
  const identity = Effect.fn(function* (whileAllowed: GuardedRead) {
    const servers = yield* status(whileAllowed);

    const unavailable = connection(servers, plan);
    if (unavailable) {
      return yield* unavailable;
    }

    const failure = yield* remote(
      /** Require the assigned directory and one current access record matching the planned scope. */
      async function verifyCatalogAccess(signal) {
        /** Request the resources published by the connected servers. */
        function requestCatalog() {
          return client.mcp.resource.catalog(
            {
              location,
            },
            {
              signal,
            },
          );
        }

        const catalog = await whileAllowed(requestCatalog);
        if (catalog.location.directory !== directory) {
          return unsafe;
        }

        /** Return true for the planned server's current access resource. */
        function isSourceAccessRecord({
          server,
          name,
        }: NonNullable<typeof catalog.data.resources>[number]) {
          return server === plan.source.server && name === "current-access";
        }

        /** Collect current access resources belonging to the planned source server. */
        function collectSourceAccessRecords() {
          return catalog.data.resources.filter(isSourceAccessRecord);
        }

        const current = collectSourceAccessRecords();
        if (current.length !== 1) {
          return unauthorized;
        }

        if (current[0]?.uri !== accessUri(plan.scope)) {
          return new SourceFailure({
            reason: "ChangedAccount",
          });
        }

        return undefined;
      },
    );
    if (failure) {
      return yield* failure;
    }
  });

  /** Check the native rules of the research agent in the assigned directory. */
  const checkAgent = (whileAllowed: GuardedRead) =>
    remote(
      /** Deny reads unless the assigned directory's research agent permits the planned action. */
      async function authorizeDirectoryRead(signal) {
        /** Request the research agent as configured for this directory. */
        function requestAgent() {
          return client.agent.get(
            {
              agentID: researchAgent,
              location,
            },
            {
              signal,
            },
          );
        }

        const agent = await whileAllowed(requestAgent);

        /** The agent reports another directory or lacks permission for the planned read. */
        function failsDirectoryOrReadPolicy() {
          return agent.location.directory !== directory || !allowsRead(agent.data, plan.action);
        }

        if (failsDirectoryOrReadPolicy()) {
          throw denied;
        }
      },
    );

  /** Verify agent and session restrictions, then recheck source identity before reporting session violations. */
  const verify = Effect.fn(function* (
    { session: sessionID, project }: Session,
    whileAllowed: GuardedRead,
  ) {
    yield* checkAgent(whileAllowed);

    const failure = yield* remote(
      /** Reject saved project permissions or session inbox entries before inspecting the live tools. */
      async function inspectLiveSessionTools(signal) {
        /** Request permissions saved for the whole project. */
        function requestSavedPermissions() {
          return client.permission.saved.list(
            {
              projectID: project,
            },
            {
              signal,
            },
          );
        }

        const saved = await whileAllowed(requestSavedPermissions);
        if (saved.length !== 0) {
          return unsafe;
        }

        /** Request prompts waiting in the session's inbox. */
        function requestInbox() {
          return client.session.inbox.list(
            {
              sessionID,
            },
            {
              signal,
            },
          );
        }

        const inbox = await whileAllowed(requestInbox);
        if (inbox.length !== 0) {
          return unsafe;
        }

        /** Request the live context, which includes private history. */
        function requestContext() {
          return client.experimental.session.contextRaw(
            {
              sessionID,
              includePrompt: true,
            },
            {
              signal,
            },
          );
        }

        const context = await whileAllowed(requestContext);

        /** The context is not live or its session, model, or provider differs. */
        function failsLiveContextMatch() {
          return (
            context.sessionID !== sessionID ||
            context.source !== "live" ||
            context.model?.id !== model.id ||
            context.model.providerID !== model.providerID
          );
        }

        if (failsLiveContextMatch()) {
          return unsafe;
        }

        return offered(context, plan);
      },
    );

    // A changed identity invalidates the check itself and takes precedence over its evidence.
    yield* identity(whileAllowed);

    if (failure) {
      return yield* failure;
    }
  });

  return {
    initialize,
    identity,
    verify,
  };
}
