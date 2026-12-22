import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { isDeepStrictEqual } from "node:util";
import { legacyAdapter } from "../core/binding.ts";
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
} from "./runtime.ts";
import { createAccessPolicy } from "./access-policy.ts";
import { correlation, history } from "./history.ts";
import { openCodeStore, operations, uncertain, type SubmissionGuard } from "./operations.ts";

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

/** Scope saved research sessions to the checked project, build and profile. */
function researchBinding(project: string, profile: string) {
  return {
    project,
    build: "2.5.1",
    profile,
  };
}

/** Defer to the client's defaults by omitting agent and permission overrides. */
function unrestrictedSession() {
  return {};
}

/** Forward only the agent and permission rules, never the local profile identity. */
function restrictedSession(agent: string, permissions: Restriction["permissions"]) {
  return {
    agent,
    permissions,
  };
}

/** Select the session overrides for this assignment. */
function sessionRestrictions(restriction?: Restriction) {
  if (!restriction) {
    return unrestrictedSession();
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

/** Common service, project and operation fences for dedicated OpenCode sessions. */
export function assignment(options: Options, sql: SqlClient.SqlClient, restriction?: Restriction) {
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

  /** Verify access and the service version without opening the project. */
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
    }

    return remote(requireSupportedVersion);
  }

  /** Verify access, the service version and the project, then return its ID and the target's store. */
  const check = Effect.fn(function* (target: Target, action: string) {
    // Reading the location runs the project's plugins, so refuse an unsupported service first.
    yield* checkService(target, action);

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
      project,
      store,
    };
  });

  /** Return verified session details or undefined without a record; report mismatches as uncertain. */
  const locate = Effect.fn(function* (target: Target, action = "loadSession") {
    const { project, store } = yield* check(target, action);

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
      store,
      project,
      outcome: session.outcome,
    };
  });

  /** Reserve and create the target's session, then store and return its verified ID. */
  const create = Effect.fn(function* (target: Target) {
    const { store, project } = yield* check(target, "create");

    // A lost creation reply must leave a durable reservation that prevents a second session.
    yield* withholdFailure(store.reserve, target, "create");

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
            ...sessionRestrictions(restriction),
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

/** The last acknowledged exchange was interrupted. */
function cancelledObservation() {
  return {
    state: "cancelled",
  } as const;
}

/** No usable result was produced for the requested operation. */
export function failedObservation() {
  return {
    state: "failed",
  } as const;
}

/** Keep the session and last acknowledged message together as the completion reference. */
function completedObservation(reference: string) {
  return {
    state: "completed",
    reference,
  } as const;
}

/** Translate an inactive, confirmed session's outcome into a runtime observation. */
function settledObservation(session: string, result: NonNullable<ReturnType<typeof history>>) {
  if (result.outcome === "interrupted") {
    return cancelledObservation();
  }

  if (result.outcome === "failed") {
    return failedObservation();
  }

  return completedObservation(`${session}:${result.ids.at(-1)}`);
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

/** Build OpenCode runtime services for capability discovery, sessions, dispatch, observation, reconciliation, and cancellation. */
function adapter(options: Options, sql: SqlClient.SqlClient, permit: SubmissionGuard) {
  const assigned = assignment(options, sql);

  const { client, checkService, authorize, guard, withholdFailure, create, locate, readHistory } =
    assigned;

  const { sessionActivity, sendPrompt } = bindSessionTransport(assigned);

  /** Report work status from session history, activity, and outcome; treat invalid records as uncertain. */
  const observe = Effect.fn(function* ({ target, session }: Work) {
    const saved = yield* locate(target, "observe");

    if (!saved?.submitted) {
      return yield* uncertain;
    }

    if (saved.session !== session) {
      return yield* uncertain;
    }

    const whileAllowed = guard(target, "observe");

    const messages = yield* readHistory(session, whileAllowed);

    const result = history(target, messages);
    if (!result) {
      return yield* uncertain;
    }

    const active = yield* sessionActivity(whileAllowed);

    if (isRunningWithoutOutcome(active[session], result.outcome)) {
      return runningObservation();
    }

    /** An activity entry exists, history lacks an outcome, or session and history outcomes differ. */
    const hasActivityOrUnconfirmedOutcome = () =>
      isListedAsActive(active, session) || !result.outcome || saved.outcome !== result.outcome;

    if (hasActivityOrUnconfirmedOutcome()) {
      return unknownObservation();
    }

    return settledObservation(session, result);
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

      const saved = yield* locate(target, "dispatch");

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

      yield* withholdFailure(saved.store.claim(session, permit), target, "dispatch");

      // A lost transport reply must not let a second submission claim the same session.
      yield* sendPrompt(target, session, payload);
    }),
  });

  /** Request interruption only for running sessions; report uncertainty if OpenCode does not confirm. */
  const cancel = Effect.fn(function* (work: Work) {
    const current = yield* observe(work);
    if (current.state !== "running") {
      return yield* uncertain;
    }

    const receipt = yield* remote(
      /** Recheck cancellation permission before asking OpenCode to interrupt the session. */
      function interruptSession(signal) {
        authorize(work.target, "requestCancellation");

        return client.session.interrupt(
          {
            sessionID: work.session,
          },
          {
            signal,
          },
        );
      },
    );
    if (receipt?.interrupted !== true) {
      return yield* uncertain;
    }

    return "requested" as const;
  });

  /** Return the target's verified session identifier or undefined when no record exists. */
  function locateSession(target: Target) {
    /** Extract the saved session identifier or return undefined without a record. */
    function savedSessionId(value: Effect.Success<ReturnType<typeof locate>>) {
      return value?.session;
    }

    return locate(target).pipe(Effect.map(savedSessionId));
  }

  return Context.make(AgentRuntime, {
    /**
     * Verify phase access and the service version, then report capabilities without hard
     * requirements or estimates.
     */
    probe: (target, phase) =>
      // Reading the location makes OpenCode run the project's plugins, and a probe precedes any
      // recorded intent. Creating or locating the session verifies the project.
      checkService(target, phase).pipe(
        Effect.as({
          target,
          phase,
          capabilities,
          hard: {},
          estimates: {},
        }),
      ),
  }).pipe(
    Context.add(Sessions, {
      create,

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

/** Bind one assignment to OpenCode 2.5.1. The guard runs inside the submission transaction. */
export function openCode(options: Options, permit: SubmissionGuard = Effect.succeed(true)) {
  /** Reuse one operation store for each acquired runtime. */
  function bind(sql: SqlClient.SqlClient) {
    return adapter(options, sql, permit);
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

/** List the place values in their recorded order, or nothing while the place is unknown. */
function placeIdentity(place?: Place) {
  return place ? [place.directory, place.workspace] : [];
}

/**
 * Register OpenCode 2.5.1 as an agent executor without contacting the service.
 * It throws when the service URL is not a bare origin.
 * Registration fixes the URL and model. Each binding takes the current headers and access rule.
 */
export function openCodeExecutor(options: ServiceOptions): Registration<Executor> {
  const { baseUrl } = options;

  // Copy the model, so a later change of the options cannot part the real target from its identity.
  const model = {
    ...options.model,
  };

  // Bindings persist a digest of this URL, so a credential must never reach the identity.
  requireBareOrigin(baseUrl);

  /** Identify the service and model without credential headers. */
  function identity(place?: Place) {
    // Saved registration digests depend on this order, so a reordered list would block old runs.
    return [baseUrl, ...placeIdentity(place), model.providerID, model.id];
  }

  /** Build the OpenCode lifecycle services for the assigned place. */
  function bind(place: Place, permit: SubmissionGuard) {
    return openCode(
      {
        // Credentials rotate and access is decided live, so only the target below is fixed.
        ...options,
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
