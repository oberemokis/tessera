import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { legacyAdapter } from "../core/binding.ts";
import { jsonDigest } from "../digest.ts";
import { agentContract, type Executor, type Place, type Registration } from "./adapters.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  RuntimeFailure,
  Sessions,
  Target,
  type ObservationResult,
  type Offer,
} from "./runtime.ts";
import { createAccessPolicy } from "./access-policy.ts";
import { type ChildLimits, checkedLimits, judgeChildren } from "./child-limits.ts";
import { correlation } from "./history.ts";
import { attemptState, bindBackgroundWork } from "./opencode-background.ts";
import { restrictedStage, routeRestriction } from "./opencode-restricted-session.ts";
import { routeDigest, type RestrictedRoute } from "./opencode-settings.ts";
import { stopWork } from "./opencode-stop.ts";
import {
  hasSavedEnd,
  observeWork,
  requireUncancelled,
  turnUnit,
  workLimit,
} from "./opencode-work.ts";
import { openCodeStore, operations, uncertain, type SubmissionGuard } from "./operations.ts";
import { ownWorkHistory } from "./work-history.ts";
import { workStore } from "./work-store.ts";

/** Trusted endpoint, credential headers and current workspace lease policy. */
export type Options = {
  /** Supply the trusted OpenCode service origin without credentials or a path. */
  baseUrl: string;

  /** Supply credential headers for requests to the OpenCode service. */
  headers: Record<string, string>;

  /** Supply the project directory that OpenCode sessions must match. */
  directory: string;

  /** Supply the workspace that scopes access to target actions. */
  workspace: string;

  /** Select the session model by its model and provider identifiers. */
  model: {
    /** Supply the model identifier within the selected provider. */
    id: string;
    /** Identify the provider that supplies the session model. */
    providerID: string;
  };

  /** Supply a rule that allows or denies each target action. */
  allow: (target: Target, action: string) => boolean;

  /** Optionally override the global fetch function for OpenCode requests. */
  fetch?: typeof fetch;

  /**
   * Restrict the stage to an approved route. The adapter then refuses whatever it cannot prove.
   * An absent key leaves the stage unrestricted.
   */
  restricted?: RestrictedRoute;

  /**
   * Allow direct child sessions within these limits, which count for all children of an attempt
   * together. Observing the stage stops its work once a limit is reached. An absent key allows no
   * child session. A restricted route excludes this key, because it decides about children itself.
   */
  children?: ChildLimits;
};

const capabilities = Object.freeze(["loadSession", "dispatch", "observe", "requestCancellation"]);

export const denied = new RuntimeFailure({
  reason: "Denied",
});

/** Validate a single history page before consuming its cursor. */
function invalidPage(data: unknown) {
  return !Array.isArray(data) || data.length > 1;
}

/** Do not follow an empty page or a cycle, even if the server advertises a next page. */
function invalidCursor(next: unknown, cursors: ReadonlySet<string>, count: number) {
  return !next || typeof next !== "string" || cursors.has(next) || !count;
}

/** Supply a target and session identifier for observation, reconciliation, or cancellation. */
type Work = {
  /** Supply the target whose session the runtime should observe or cancel. */
  target: Target;
  /** Identify the OpenCode session to observe or cancel. */
  session: string;
};

/**
 * Bound a service request without disclosing transport errors.
 * @param call - Operation receiving a signal for caller cancellation or the 15-second deadline.
 * @returns An effect preserving the shared denial and mapping other failures to an unknown outcome.
 */
export function remote<A>(call: (signal: AbortSignal) => Promise<A>) {
  /** Call the service with caller cancellation and a 15-second timeout. */
  function callWithDeadline(signal: AbortSignal) {
    return call(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
  }

  /** Preserve the runtime's access denial and classify other errors as uncertain. */
  function serviceFailure(error: unknown) {
    return error === denied ? denied : uncertain;
  }

  return Effect.tryPromise({
    try: callWithDeadline,
    catch: serviceFailure,
  });
}

/** Ask for the oldest message before following any server cursor. */
function firstMessage(sessionID: string) {
  return {
    sessionID,
    limit: 1,
    order: "asc" as const,
  };
}

/** A continuation already encodes the ordering of its first request. */
function nextMessage(sessionID: string, cursor: string) {
  return {
    sessionID,
    limit: 1,
    cursor,
  };
}

/** Reject malformed data before appending anything from this page to the observation. */
async function readMessagePage(
  client: OpenCodeClient,
  query:
    /** Begin in ascending order. */
    | ReturnType<typeof firstMessage>
    /** Resume in the order encoded by the cursor. */
    | ReturnType<typeof nextMessage>,
  signal: AbortSignal,
) {
  const page = await client.message.list(query, {
    signal,
  });
  if (invalidPage(page.data)) {
    throw uncertain;
  }

  return page;
}

/** A continuation must make progress and must not send the reader back to an earlier page. */
function rememberContinuation(
  page: Awaited<ReturnType<typeof readMessagePage>>,
  cursors: Set<string>,
) {
  const next = page.cursor.next;
  if (next == null) {
    return undefined;
  }

  if (invalidCursor(next, cursors, page.data.length)) {
    throw uncertain;
  }

  cursors.add(next);

  return next;
}

/**
 * Send one read on behalf of a single target and action.
 * It rejects with the shared denial unless access holds both before the request and after its reply.
 */
export type GuardedRead = <A>(request: () => Promise<A>) => Promise<A>;

/** Read a bounded ascending history; a broken cursor invalidates the whole observation. */
async function pages(
  client: OpenCodeClient,
  sessionID: string,
  signal: AbortSignal,
  whileAllowed: GuardedRead,
) {
  const messages: unknown[] = [];

  const cursors = new Set<string>();

  let cursor:
    /** Use the server's cursor to request the next history page. */
    | string
    /** Request the first history page in ascending order without a cursor. */
    | undefined;

  for (let i = 0; i < 256; i++) {
    const query = cursor ? nextMessage(sessionID, cursor) : firstMessage(sessionID);

    /** Fetch the page selected by the current cursor. */
    const nextPage = () => readMessagePage(client, query, signal);

    // The last page needs the same check: no later request would notice a revoked grant.
    const page = await whileAllowed(nextPage);

    messages.push(...page.data);

    cursor = rememberContinuation(page, cursors);
    if (cursor === undefined) {
      return messages;
    }
  }

  throw uncertain;
}

/** A separate binding prevents ordinary sessions from reopening restricted work. */
type Restriction = {
  /** Specify the agent that restricted sessions must use. */
  agent: string;

  /** Identify the profile that scopes stored operations for restricted sessions. */
  profile: string;

  /** Supply the ordered permission rules that restricted sessions must match exactly. */
  permissions: {
    /** Name the action the permission rule governs. */
    action: string;
    /** Identify the resource the permission rule covers. */
    resource: string;
    /** Choose whether to deny the action or require approval. */
    effect:
      /** Block the action on the specified resource. */
      | "deny"
      /** Request approval before allowing the action on the specified resource. */
      | "ask";
  }[];
};

/** Refuse the described service before anything opens the project. */
type Admission = (info: unknown) => Effect.Effect<void, RuntimeFailure>;

/** Judge a service while it creates the session of a restricted stage. */
type CreationGate = {
  /** Judge the service information, which is all that has been requested so far. */
  admit: Admission;

  /** Ask again which process answers and judge it like `admit`. This opens no project. */
  readmit: (target: Target) => Effect.Effect<void, RuntimeFailure>;

  /**
   * Open the project and wait until the service knows the agent of the session. The process is
   * judged again before each read.
   */
  awaitAgent: (target: Target, whileAllowed: GuardedRead) => Effect.Effect<void, RuntimeFailure>;
};

/** Continue without a check or a request. */
function passGate() {
  return Effect.void;
}

/** Stages without an approved route pass every gate. */
const openGate: CreationGate = {
  admit: passGate,
  readmit: passGate,
  awaitAgent: passGate,
};

/** Scope saved restricted sessions to the checked project, build and profile. */
function researchBinding(project: string, profile: string) {
  return {
    project,
    build: "2.5.1",
    profile,
  };
}

/** Take the tool for child sessions away. */
const noChildren: Restriction["permissions"][number] = {
  action: "subagent",
  resource: "*",
  effect: "deny",
};

/** Take the tools for automations away. Their work could begin after the stage, unseen by it. */
const noAutomations: Restriction["permissions"][number] = {
  action: "automation_*",
  resource: "*",
  effect: "deny",
};

/**
 * Keep the agent of the service. Without limits the session can start no child, because nothing
 * would bound it. A child gets a copy of these rules from the session above it.
 */
function unrestrictedSession(children?: ChildLimits) {
  return {
    permissions: children ? [noAutomations] : [noChildren, noAutomations],
  };
}

/** Forward only the agent and permission rules, never the local profile identity. */
function restrictedSession(agent: string, permissions: Restriction["permissions"]) {
  return {
    agent,
    permissions,
  };
}

/** Select the session overrides for this assignment. */
function sessionRestrictions(restriction?: Restriction, children?: ChildLimits) {
  if (!restriction) {
    return unrestrictedSession(children);
  }

  return restrictedSession(restriction.agent, restriction.permissions);
}

/** Report whether the text is exactly an origin, with no credentials, path or query. */
function isBareOrigin(baseUrl: string) {
  // Parsing first matters: the URL constructor's own error would repeat the rejected text.
  return URL.canParse(baseUrl) && new URL(baseUrl).origin === baseUrl;
}

/** Refuse a service URL that could carry a credential, without repeating it in the error. */
function requireBareOrigin(baseUrl: string) {
  if (!isBareOrigin(baseUrl)) {
    throw Error("Expected a credential-free service origin");
  }
}

/** The host, in the form of a parsed URL, always belongs to this machine. */
function isLoopbackHost(host: string) {
  // A domain name can also start with these digits, so the host must be an address.
  const isLoopbackAddress = isIPv4(host) && host.startsWith("127.");

  return isLoopbackAddress || host === "localhost" || host === "[::1]";
}

/**
 * Refuse a restricted stage on another machine, without repeating the address in the error.
 * The process ID and the files that prove the settings belong to this machine. The caller has
 * already checked that the URL is a bare origin.
 */
function requireLocalService(baseUrl: string, route?: RestrictedRoute) {
  if (!route) {
    return;
  }

  if (!isLoopbackHost(new URL(baseUrl).hostname)) {
    throw Error("Expected a loopback service origin for a restricted stage");
  }
}

/**
 * Common service, project and operation fences for dedicated OpenCode sessions. Only the checked
 * copy of the limits allows child sessions. The key in the options alone does not.
 */
export function assignment(
  options: Options,
  sql: SqlClient.SqlClient,
  restriction?: Restriction,
  children?: ChildLimits,
) {
  const { baseUrl, headers, directory, workspace, model, allow } = options;

  requireBareOrigin(baseUrl);

  const client = OpenCode.make({
    baseUrl,
    headers,
    fetch: options.fetch ?? fetch,
  });

  const bind = operations(sql);

  const { canAccess } = createAccessPolicy(workspace, allow);

  /** Raise an access denial when workspace policy forbids the target action. */
  function authorize(target: Target, action: string) {
    if (!canAccess(target, action)) {
      throw denied;
    }
  }

  /** Bind one target and action to every read made on their behalf. */
  function guard(target: Target, action: string): GuardedRead {
    /** A grant can end while the request is in flight, so ask again before using its reply or failure. */
    async function whileAllowed<A>(request: () => Promise<A>) {
      authorize(target, action);

      try {
        return await request();
      } finally {
        authorize(target, action);
      }
    }

    return whileAllowed;
  }

  /** Ask again after a wait outside the guarded reads, before its result leaves the adapter. */
  const confirm = Effect.fn(function* (target: Target, action: string) {
    if (!canAccess(target, action)) {
      return yield* denied;
    }
  });

  /** Report a failed write only while the caller may still learn the state it revealed. */
  function withholdFailure<A, R>(
    write: Effect.Effect<A, RuntimeFailure, R>,
    target: Target,
    action: string,
  ) {
    /** Replace the failure with a denial once access has ended. */
    function confirmAccess() {
      return confirm(target, action);
    }

    return Effect.tapError(write, confirmAccess);
  }

  /** Read session history with authorization around each page and a 15-second overall timeout. */
  function readHistory(session: string, whileAllowed: GuardedRead) {
    /** Abort the whole history lookup when its caller stops listening. */
    function load(signal: AbortSignal) {
      return pages(client, session, signal, whileAllowed);
    }

    return remote(load);
  }

  /** Describe the service after checking access and its version, without opening the project. */
  function checkService(target: Target, action: string) {
    const whileAllowed = guard(target, action);

    /** Report any service other than OpenCode 2.5.1 as uncertain. */
    async function requireSupportedVersion(signal: AbortSignal) {
      /** Request the version of the running service. */
      function requestServerInfo() {
        return client.server.info({
          signal,
        });
      }

      const info = await whileAllowed(requestServerInfo);

      /** The service reports a version other than the one this adapter supports. */
      function hasUnsupportedVersion() {
        return info.version !== "2.5.1";
      }

      if (hasUnsupportedVersion()) {
        throw uncertain;
      }

      return info;
    }

    return remote(requireSupportedVersion);
  }

  /** Verify access, the service and the project, then describe them with the target's store. */
  const check = Effect.fn(function* (
    target: Target,
    action: string,
    admit: Admission = openGate.admit,
  ) {
    // Reading the location runs the project's plugins, so refuse an unfit service first.
    const info = yield* checkService(target, action);

    yield* admit(info);

    const whileAllowed = guard(target, action);

    const project = yield* remote(
      /** Return the project identifier after verifying the configured directory. */
      async function resolveProjectId(signal) {
        /** Request the project that owns the configured directory. */
        function requestLocation() {
          return client.location.get(
            {
              location: {
                directory,
              },
            },
            {
              signal,
            },
          );
        }

        const location = await whileAllowed(requestLocation);

        /** OpenCode reports another directory or no project ID. */
        function hasInvalidProjectLocation() {
          return location.directory !== directory || !location.project.id;
        }

        if (hasInvalidProjectLocation()) {
          throw uncertain;
        }

        return location.project.id;
      },
    );

    const research = restriction ? researchBinding(project, restriction.profile) : undefined;

    const store = bind(target, baseUrl, directory, model, research);

    return {
      info,
      project,
      store,
    };
  });

  /**
   * Return verified session details or undefined without a record; report mismatches as uncertain.
   * The admission judges the service before the lookup opens the project.
   */
  const locate = Effect.fn(function* (
    target: Target,
    action = "loadSession",
    admit: Admission = openGate.admit,
  ) {
    const { info, project, store } = yield* check(target, action, admit);

    const lookup = yield* Effect.exit(store.lookup);

    // A missing or mismatched record is also private once access has ended.
    yield* confirm(target, action);

    const saved = yield* lookup;
    if (!saved) {
      return undefined;
    }

    const sessionID = saved.session;

    const whileAllowed = guard(target, action);

    const session = yield* remote(
      /** Fetch the OpenCode session using its stored identifier. */
      function fetchSavedSession(signal) {
        /** Request the current session details. */
        function requestSession() {
          return client.session.get(
            {
              sessionID,
            },
            {
              signal,
            },
          );
        }

        return whileAllowed(requestSession);
      },
    );

    /** Restricted reads cannot inherit another session's authority through a parent or fork. */
    function violatesRestriction() {
      if (!restriction) {
        return false;
      }

      return (
        session.agent !== restriction.agent ||
        session.parentID !== undefined ||
        session.fork !== undefined ||
        !isDeepStrictEqual(session.permissions, restriction.permissions)
      );
    }

    /** Refuse a changed session even when the host still recognizes its stored identifier. */
    function violatesSessionRequirements(expectedId: string) {
      return (
        session?.id !== expectedId ||
        session.location?.directory !== directory ||
        session.model?.id !== model.id ||
        session.model.providerID !== model.providerID ||
        session.revert !== undefined ||
        violatesRestriction() ||
        session.projectID !== project ||
        !isDeepStrictEqual(session.metadata, correlation(target))
      );
    }

    if (violatesSessionRequirements(sessionID)) {
      return yield* uncertain;
    }

    return {
      ...saved,
      info,
      store,
      project,
      outcome: session.outcome,
    };
  });

  /** Reserve and create the target's session, then store and return its verified ID. */
  const create = Effect.fn(function* (target: Target, gate: CreationGate = openGate) {
    const { store, project } = yield* check(target, "create", gate.admit);

    // The wait can end between two guarded reads, so its refusal needs its own access check.
    yield* withholdFailure(gate.awaitAgent(target, guard(target, "create")), target, "create");

    // A lost creation reply must leave a durable reservation that prevents a second session.
    yield* withholdFailure(store.reserve, target, "create");

    // The reservation can wait so long that another process takes the address. A refusal here keeps
    // the operation spent on purpose, because a reservation is never reclaimed.
    yield* withholdFailure(gate.readmit(target), target, "create");

    const session = yield* remote(
      /** Reauthorize creation and request a fixed-title session with target metadata and applicable restrictions. */
      function createTargetSession(signal) {
        authorize(target, "create");

        // A fixed title prevents an extra model request for title generation.
        return client.session.create(
          {
            title: "Tessera",
            location: {
              directory,
            },
            model,
            metadata: correlation(target),
            ...sessionRestrictions(restriction, children),
          },
          {
            signal,
          },
        );
      },
    );

    /** The response lacks a nonblank string ID or the expected project ID. */
    function hasInvalidNewSessionIdentity() {
      return typeof session?.id !== "string" || !session.id.trim() || session.projectID !== project;
    }

    if (hasInvalidNewSessionIdentity()) {
      return yield* uncertain;
    }

    // Save the session even if access has ended. Without it, a restored caller could never reattach.
    yield* store.attach(session.id);

    yield* confirm(target, "create");

    return session.id;
  });

  return {
    client,
    canAccess,
    checkService,
    authorize,
    guard,
    confirm,
    withholdFailure,
    create,
    locate,
    readHistory,
  };
}

/** Use one client for activity reads and reauthorize prompts immediately before delivery. */
export function bindSessionTransport({ client, authorize }: ReturnType<typeof assignment>) {
  /** Reject malformed activity data rather than treating an unreadable session as idle. */
  const sessionActivity = Effect.fn(function* (whileAllowed: GuardedRead) {
    const active = yield* remote(
      /** Request current session activity from OpenCode with cancellation support. */
      function fetchActiveSessions(signal) {
        /** Request the activity of every session on the service. */
        function requestActivity() {
          return client.session.active({
            signal,
          });
        }

        return whileAllowed(requestActivity);
      },
    );

    /** OpenCode returns null, an array, or a non-object activity response. */
    function lacksSessionActivityMap() {
      return !active || typeof active !== "object" || Array.isArray(active);
    }

    if (lacksSessionActivityMap()) {
      return yield* uncertain;
    }

    return active;
  });

  /** Reauthorize at the transport boundary and require a receipt from the claimed session. */
  const sendPrompt = Effect.fn(function* (target: Target, session: string, payload: string) {
    const receipt = yield* remote(
      /** Reauthorize dispatch and send the prompt with target metadata to the session. */
      function sendSessionPrompt(signal) {
        authorize(target, "dispatch");

        return client.session.prompt(
          {
            sessionID: session,
            text: payload,
            metadata: correlation(target),
          },
          {
            signal,
          },
        );
      },
    );

    /** The receipt lacks an identifier or does not match the requested session. */
    function hasInvalidPromptReceipt() {
      return !receipt?.id || receipt.sessionID !== session;
    }

    if (hasInvalidPromptReceipt()) {
      return yield* uncertain;
    }
  });

  return {
    sessionActivity,
    sendPrompt,
  };
}

/** A running activity entry is provisional only while the matching outcome is absent. */
export function isRunningWithoutOutcome(
  activity:
    /** The service currently lists this session as active. */
    | Awaited<ReturnType<OpenCodeClient["session"]["active"]>>[string]
    /** The service has no activity entry for the session. */
    | undefined,
  outcome?: string,
) {
  return activity?.type === "running" && !outcome;
}

/** Only a missing entry proves that a session has settled. An unreadable one, such as null, does not. */
export function isListedAsActive(
  active: Awaited<ReturnType<OpenCodeClient["session"]["active"]>>,
  session: string,
) {
  return Object.hasOwn(active, session);
}

/** The remote session is active without a final message. */
export function runningObservation() {
  return {
    state: "running",
  } as const;
}

/** No durable outcome agrees with the remote history yet. */
export function unknownObservation() {
  return {
    state: "unknown",
  } as const;
}

/** No usable result was produced for the requested operation. */
export function failedObservation() {
  return {
    state: "failed",
  } as const;
}

/**
 * Check the persisted submission fence against the requested session.
 * @param saved Verified binding loaded for this operation.
 * @param session Session about to receive the first prompt.
 * @returns True only for the matching session before its submission claim.
 */
export function canSubmitSession(
  saved: {
    /** OpenCode session attached to the operation. */
    readonly session: string;
    /** A committed claim rules out another prompt, even after a lost reply. */
    readonly submitted: boolean;
  },
  session: string,
) {
  return saved.session === session && !saved.submitted;
}

/**
 * Build OpenCode runtime services for capability discovery, sessions, dispatch, observation,
 * reconciliation, and cancellation. A route in the copied approval restricts all of them. Limits
 * for children act on the session at its creation and on its work at each observation.
 */
function adapter(
  options: Options,
  sql: SqlClient.SqlClient,
  permit: SubmissionGuard,
  { restricted: route, children }: Approval,
) {
  const assigned = assignment(options, sql, route && routeRestriction(route), children);

  requireLocalService(options.baseUrl, route);

  const { client, checkService, guard, confirm, withholdFailure, create, locate, readHistory } =
    assigned;

  const { sessionActivity, sendPrompt } = bindSessionTransport(assigned);

  const store = workStore(sql);

  const { workReader, workStopper } = bindBackgroundWork({
    ...assigned,
    directory: options.directory,
    remote,
    sessionActivity,
  });

  const stage =
    route &&
    restrictedStage(route, options, {
      client,
      canAccess: assigned.canAccess,
      checkService,
      remote,
    });

  /** Add the startup evidence of a restricted stage. Any other offer stays without the key. */
  function startupObservations(info: unknown): Pick<Offer, "observations"> {
    return stage
      ? {
          observations: stage.startupEvidence(info),
        }
      : {};
  }

  /** Create the session only on a service that passes the gate of a restricted stage. */
  function createSession(target: Target) {
    return create(target, stage);
  }

  /**
   * Find the submitted session of this work; reject any other record.
   * The admission judges the service of a restricted stage before anything opens the project.
   */
  const locateWork = Effect.fn(function* ({ target, session }: Work, admit?: Admission) {
    const saved = yield* locate(target, "observe", admit);

    if (!saved?.submitted) {
      return yield* uncertain;
    }

    if (saved.session !== session) {
      return yield* uncertain;
    }

    return saved;
  });

  /** Receive a submitted session that was found and checked. */
  type LocatedWork = Effect.Success<ReturnType<typeof locateWork>>;

  /** Read the history of the located session; reject an invalid one. */
  const readWork = Effect.fn(function* ({ target, session }: Work, saved: LocatedWork) {
    const messages = yield* readHistory(session, guard(target, "observe"));

    const ownMessages = stage ? stage.ownMessages(messages) : messages;

    const history = ownWorkHistory(target, ownMessages);
    if (!history) {
      return yield* uncertain;
    }

    return {
      saved,
      messages,
      ownMessages,
      history,
    };
  });

  /** Read the located session with its background work, save what is known and decide from it. */
  const observeAttempt = Effect.fn(function* (work: Work, saved: LocatedWork) {
    const { target, session } = work;

    const current = yield* readWork(work, saved);

    const observing = observeWork(workReader(target), store, {
      target,
      session,
      history: current.history,
      messages: current.ownMessages,
      outcome: current.saved.outcome,
    });

    const observed = yield* withholdFailure(observing, target, "observe");

    // Access can end during the writes, which follow the last guarded read.
    yield* confirm(target, "observe");

    return {
      ...current,
      ...observed,
    };
  });

  /** Receive one observation together with the session and the history behind it. */
  type Attempt = Effect.Success<ReturnType<typeof observeAttempt>>;

  /**
   * Let a restricted stage go on or accept its result only with fresh proof of every control. A
   * cancelled stage never goes on, so its waiting requests stay unanswered.
   */
  const proveControls = Effect.fn(function* (
    target: Target,
    { saved, messages, cancelled }: Attempt,
    { state }: ObservationResult,
  ) {
    if (!stage) {
      return;
    }

    const whileAllowed = guard(target, "observe");

    /** Tell whether the stage still works and nobody has cancelled it. */
    function mayResume() {
      return state === "running" && !cancelled;
    }

    if (mayResume()) {
      const checking = withholdFailure(requireUncancelled(store, target), target, "observe");

      yield* stage.resume(target, saved, whileAllowed, checking);
    }

    // Any other end gives no result, so it needs no proof.
    if (state === "completed") {
      yield* stage.confirmResult(saved, messages, whileAllowed);
    }
  });

  /**
   * Claim the session for its only prompt. The lookup has judged only the startup controls of a
   * restricted stage, so the stage must pass its submission gate before the claim. The claim can
   * wait without a bound, and meanwhile another process can take the address or the session can
   * change. The stage therefore asks again which process answers and judges the session again.
   * The caller must send the prompt next, with nothing in between.
   */
  const claimSession = Effect.fn(function* (
    target: Target,
    saved: NonNullable<Effect.Success<ReturnType<typeof locate>>>,
  ) {
    if (!stage) {
      yield* saved.store.claim(saved.session, permit);

      return;
    }

    const whileAllowed = guard(target, "dispatch");

    // A refusal here does not spend the operation.
    yield* stage.admitSubmission(saved, whileAllowed);

    yield* stage.claim(saved, permit);

    // The guard of the claim can wait so long that another process takes the address. The next
    // judgement sends requests that open the project, so the process must be proven before it.
    const info = yield* checkService(target, "dispatch");

    yield* stage.admit(info);

    const current = {
      ...saved,
      info,
    };

    // The session can change during the same wait. A refusal after the claim leaves the session
    // without a prompt, so a later `submit` of the same work sends nothing.
    yield* stage.admitSubmission(current, whileAllowed);
  });

  /**
   * Account for the turn of a session on behalf of one operation, whose access the caller has just
   * checked. Repeating it changes nothing. A refusal means that nothing may be sent to the session.
   */
  const enrollTurn = Effect.fn(function* (
    { target, session }: Work,
    operation:
      /** The turn is about to begin. */
      | "dispatch"
      /** The turn needs a row that can carry the cancellation. */
      | "requestCancellation",
  ) {
    const enrolling = store.enroll(target, turnUnit(session), workLimit);

    const answer = yield* withholdFailure(enrolling, target, operation);

    yield* confirm(target, operation);

    if (answer === "refused") {
      return yield* uncertain;
    }
  });

  const dispatch = Dispatch.of({
    /** Claim an empty, unsubmitted session, send the prompt, and verify its receipt. */
    submit: Effect.fn(function* ({ target, session, payload, hard, enabled }) {
      /** Flag an enabled capability the runtime does not advertise. */
      function isUnsupportedCapability(name: string) {
        return !capabilities.includes(name);
      }

      /** The request specifies hard requirements or enables an unsupported capability. */
      function requestsHardOrUnsupportedCapabilities() {
        return Object.keys(hard).length || enabled.some(isUnsupportedCapability);
      }

      if (requestsHardOrUnsupportedCapabilities()) {
        return yield* denied;
      }

      const saved = yield* locate(target, "dispatch", stage?.admit);

      if (!saved) {
        return yield* uncertain;
      }

      if (!canSubmitSession(saved, session)) {
        return yield* uncertain;
      }

      const messages = yield* readHistory(session, guard(target, "dispatch"));
      if (messages.length) {
        return yield* uncertain;
      }

      // A claimed session may work even if every later reply is lost, so its turn is saved first.
      const work = {
        target,
        session,
      };

      yield* enrollTurn(work, "dispatch");

      yield* withholdFailure(claimSession(target, saved), target, "dispatch");

      // A lost transport reply must not let a second submission claim the same session.
      yield* sendPrompt(target, session, payload);
    }),
  });

  /**
   * Admit the approved process of a restricted stage. Stopping needs no proof of the settings, but
   * without that proof the project opens only for a session that still runs.
   */
  const admitCancellation = Effect.fn(function* ({ target, session }: Work, info: unknown) {
    if (!stage) {
      return;
    }

    yield* stage.admitProcess(info);

    if (stage.mayOpenProject(info)) {
      return;
    }

    const active = yield* sessionActivity(guard(target, "observe"));

    if (!isListedAsActive(active, session)) {
      return yield* uncertain;
    }
  });

  /** What is known about the end of an attempt when somebody asks to cancel it. */
  type KnownEnd =
    /** This read proves the end. */
    | "finished now"
    /** A saved record proves the end, but nobody can read the work now. */
    | "finished earlier"
    /** Nothing proves the end. */
    | "unfinished";

  /** Read from a complete observation whether the attempt has ended. */
  function observedEnd({ decision }: Attempt): KnownEnd {
    return decision.decision === "advance" ? "finished now" : "unfinished";
  }

  /** Let the saved record decide about work that nobody can read now. A denial stays one. */
  const recallEnd = Effect.fn(function* (target: Target, failure: RuntimeFailure) {
    if (failure.reason === "Denied") {
      return yield* failure;
    }

    const isEnded = yield* withholdFailure(hasSavedEnd(store, target), target, "observe");

    const end: KnownEnd = isEnded ? "finished earlier" : "unfinished";

    return end;
  });

  /** Observe the located work and tell what is known about its end. */
  function knownEnd(work: Work, saved: LocatedWork) {
    /** Look into the saved record, because the observation failed. */
    function recall(failure: RuntimeFailure) {
      return recallEnd(work.target, failure);
    }

    return observeAttempt(work, saved).pipe(Effect.map(observedEnd), Effect.catch(recall));
  }

  /** Save the cancellation. An attempt of an older version may not have a turn to carry it yet. */
  const saveCancellation = Effect.fn(function* (work: Work) {
    yield* enrollTurn(work, "requestCancellation");

    yield* withholdFailure(store.cancel(work.target), work.target, "requestCancellation");
  });

  /** Ask OpenCode to stop the work. The caller has saved the cancellation if there is one to save. */
  const requestStop = Effect.fn(function* ({ target, session }: Work) {
    const stopping = stopWork(workStopper(target, workReader(target)), session);

    const answer = yield* withholdFailure(stopping, target, "requestCancellation");

    // Access can end during the last pause or reply, and then the answer is no longer public.
    yield* confirm(target, "requestCancellation");

    return answer;
  });

  /** Read what the children have used and name the limit that they have reached, if any. */
  const reachedLimit = Effect.fn(function* ({ target, session }: Work, limits: ChildLimits) {
    const uses = yield* workReader(target).childUses(session);

    const now = yield* Clock.currentTimeMillis;

    yield* confirm(target, "observe");

    return judgeChildren(limits, uses, now);
  });

  /** Go on without the confirmation of a stop, because the next read shows what still runs. */
  function forgiveLostStop(failure: RuntimeFailure): Effect.Effect<void, RuntimeFailure> {
    return failure.reason === "Denied" ? Effect.fail(failure) : Effect.void;
  }

  /** Cancel work whose children reached a limit. This needs the same right as a cancellation. */
  const stopAtLimit = Effect.fn(function* (work: Work) {
    yield* confirm(work.target, "requestCancellation");

    // Saved before any stop request, because the reply to one can be lost.
    yield* saveCancellation(work);

    yield* requestStop(work).pipe(Effect.catch(forgiveLostStop));
  });

  /**
   * Hold unfinished work to the limits for its children. Work over a limit is stopped and read
   * again. A repeated observation sends the requests again until every end is proven.
   */
  const enforceLimits = Effect.fn(function* (work: Work, attempt: Attempt) {
    if (!children) {
      return attempt;
    }

    // A limit cannot cancel work whose every end is proven.
    if (observedEnd(attempt) === "finished now") {
      return attempt;
    }

    const limit = yield* reachedLimit(work, children);

    if (limit === undefined) {
      return attempt;
    }

    yield* stopAtLimit(work);

    // The stop changes the outcome of the session, so the session is located again too.
    const saved = yield* locateWork(work);

    return yield* observeAttempt(work, saved);
  });

  /**
   * Report the state of the work. A restricted stage proves its startup controls first. Any other
   * stage is stopped here once its children reach a limit.
   */
  const observe = Effect.fn(function* (work: Work) {
    const saved = yield* locateWork(work, stage?.admit);

    const observed = yield* observeAttempt(work, saved);

    const attempt = yield* enforceLimits(work, observed);

    const status = attemptState(attempt);

    yield* proveControls(work.target, attempt, status);

    return status;
  });

  /**
   * Stop unfinished work and all of its background work. Work that this read proves finished gets
   * no request. If the work cannot be read completely, the requests are sent all the same, because
   * work that nobody can read could otherwise never be stopped. The cancellation is then saved only
   * without a saved end, so that a lost read never turns a finished attempt into a cancelled one.
   */
  const cancel = Effect.fn(function* (work: Work) {
    const { target } = work;

    /** Judge the service for this work. It answers no waiting request. */
    function admitService(info: unknown) {
      return admitCancellation(work, info);
    }

    const saved = yield* locateWork(work, admitService);

    const end = yield* knownEnd(work, saved);

    if (end === "finished now") {
      return yield* uncertain;
    }

    yield* confirm(target, "requestCancellation");

    // Saved before any stop request, because the reply to one can be lost.
    if (end === "unfinished") {
      yield* saveCancellation(work);
    }

    const answer = yield* requestStop(work);

    // No cancellation is saved for this attempt, so none may be confirmed.
    if (end === "finished earlier") {
      return yield* uncertain;
    }

    return answer;
  });

  /**
   * Return the target's verified session identifier or undefined when no record exists.
   * A restricted stage proves its startup controls before the lookup.
   */
  function locateSession(target: Target) {
    /** Extract the saved session identifier or return undefined without a record. */
    function savedSessionId(value: Effect.Success<ReturnType<typeof locate>>) {
      return value?.session;
    }

    return locate(target, "loadSession", stage?.admit).pipe(Effect.map(savedSessionId));
  }

  return Context.make(AgentRuntime, {
    /**
     * Verify phase access and the service version, then report capabilities without hard
     * requirements or estimates.
     */
    probe: (target, phase) => {
      /** Describe the current support without naming the service. */
      function describeOffer(info: unknown) {
        return {
          target,
          phase,
          capabilities,
          hard: {},
          estimates: {},
          ...startupObservations(info),
        };
      }

      // Reading the location makes OpenCode run the project's plugins, and a probe precedes any
      // recorded intent. Creating or locating the session verifies the project.
      return checkService(target, phase).pipe(Effect.map(describeOffer));
    },
  }).pipe(
    Context.add(Sessions, {
      create: createSession,

      locate: locateSession,
    }),
    Context.add(Dispatch, dispatch),
    Context.add(Observation, {
      observe,
    }),
    Context.add(Reconciliation, {
      reconcile: observe,
    }),
    Context.add(Cancellation, {
      cancel,
    }),
  );
}

/** What the owner approved for a stage: a route, limits for children or neither, but never both. */
type Approval = Pick<
  Options,
  /** Restrict the stage to an approved route. */
  | "restricted"
  /** Bound the child sessions of a stage without a route. */
  | "children"
>;

/** Copy an approved route. */
function copyRoute({ restricted }: Approval): Approval {
  return restricted
    ? {
        restricted: structuredClone(restricted),
      }
    : {};
}

/** Check and copy the limits for children. */
function copyLimits({ children }: Approval): Approval {
  return children
    ? {
        children: checkedLimits(children),
      }
    : {};
}

/** Tell whether an approval holds a route and limits, of which only one can decide. */
function isAmbiguous({ restricted, children }: Approval) {
  return restricted !== undefined && children !== undefined;
}

/**
 * Copy the approval of a stage, so that a later change by the caller cannot widen it.
 * It throws for limits that bound nothing and for limits beside a route.
 */
function copyApproval(options: Approval): Approval {
  if (isAmbiguous(options)) {
    throw Error("Expected either a restricted route or limits for child sessions");
  }

  return {
    ...copyRoute(options),
    ...copyLimits(options),
  };
}

/** Identify the approval of a stage. A stage without one adds nothing. */
function identifyApproval({ restricted, children }: Approval): readonly string[] {
  // The checked copy always has the same key order, so equal limits have equal digests.
  return [
    ...(restricted ? [routeDigest(restricted)] : []),
    ...(children ? [jsonDigest(children)] : []),
  ];
}

/**
 * Bind one assignment to OpenCode 2.5.1. The guard runs inside the submission transaction.
 * It throws for limits for children that bound nothing or stand beside a restricted route.
 */
export function openCode(options: Options, permit: SubmissionGuard = Effect.succeed(true)) {
  const approval = copyApproval(options);

  /** Reuse one operation store for each acquired runtime. */
  function bind(sql: SqlClient.SqlClient) {
    return adapter(options, sql, permit, approval);
  }

  return Layer.effectContext(Effect.map(SqlClient.SqlClient, bind));
}

/** Configure the OpenCode service before the host knows which place the work will use. */
type ServiceOptions = Omit<
  Options,
  /** Binding supplies the assigned directory. */
  | "directory"
  /** Binding supplies the assigned workspace. */
  | "workspace"
>;

/** What each binding reads again, because it can change after the registration. */
type LiveOptions = Pick<
  Options,
  /** Credentials rotate. */
  | "headers"
  /** Access is decided live. */
  | "allow"
  /** The transport belongs to the credentials. */
  | "fetch"
>;

/** Read the live options. An approval that appears only later is not among them. */
function liveOptions({ headers, allow, fetch: send }: ServiceOptions): LiveOptions {
  const live = {
    headers,
    allow,
  };

  return send
    ? {
        ...live,
        fetch: send,
      }
    : live;
}

/** List the place values in their recorded order, or nothing while the place is unknown. */
function placeIdentity(place?: Place) {
  return place ? [place.directory, place.workspace] : [];
}

/**
 * Register OpenCode 2.5.1 as an agent executor without contacting the service.
 * It throws when the service URL is not a bare origin. For a restricted stage it also throws when
 * the service is not on a loopback address. It throws for limits for children that bound nothing or
 * stand beside a restricted route.
 * Registration fixes the URL, the model, the approved route and the limits for children. Each
 * binding takes the current headers and access rule.
 */
export function openCodeExecutor(options: ServiceOptions): Registration<Executor> {
  const { baseUrl } = options;

  // Copy the model, so a later change of the options cannot part the real target from its identity.
  const model = {
    ...options.model,
  };

  const approval = copyApproval(options);

  const approvalIdentity = identifyApproval(approval);

  // Bindings persist a digest of this URL, so a credential must never reach the identity.
  requireBareOrigin(baseUrl);

  requireLocalService(baseUrl, approval.restricted);

  /** Identify the service, model and approval without credential headers. */
  function identity(place?: Place) {
    // Saved registration digests depend on this order, so a reordered list would block old runs.
    return [baseUrl, ...placeIdentity(place), model.providerID, model.id, ...approvalIdentity];
  }

  /** Build the OpenCode lifecycle services for the assigned place. */
  function bind(place: Place, permit: SubmissionGuard) {
    return openCode(
      {
        // Everything but the live options is fixed, so nothing can differ from the identity.
        ...liveOptions(options),
        ...approval,
        baseUrl,
        model,
        directory: place.directory,
        workspace: place.workspace,
      },
      permit,
    );
  }

  return {
    adapter: legacyAdapter,
    contract: agentContract,
    support: {
      capabilities,
      unverified: [],
      // Nothing here proves that creating a session keeps project plugins inactive.
      preparation: "unsafe",
    },
    identity,
    implementation: {
      bind,
      store: openCodeStore,
    },
  };
}
