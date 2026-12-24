import { Effect, Schedule, Schema as S } from "effect";
import {
  decideRead,
  effectiveEvidence,
  hasPermittedCalls,
  sessionPermissions,
  withoutLoadedInstructions,
  type Observed,
} from "./opencode-restrictions.ts";
import {
  activationEvidence,
  approvedDocument,
  controlEvidence,
  realPath,
  routeDigest,
  type RestrictedRoute,
} from "./opencode-settings.ts";
import type { assignment, GuardedRead, Options, remote } from "./opencode.ts";
import { uncertain, type operations, type SubmissionGuard } from "./operations.ts";
import { decideRestriction, type ControlEvidence, type Gate } from "./restrictions.ts";
import { RuntimeFailure, type Target } from "./runtime.ts";

/** Borrow what the adapter owns, so that every request keeps its rules and limits. */
type Host = Pick<
  ReturnType<typeof assignment>,
  /** Send requests with the credentials of the adapter. */
  | "client"
  /** Ask the current access rule without a failure. */
  | "canAccess"
  /** Ask which service answers without opening the project. */
  | "checkService"
> & {
  /** Bound one request and hide its transport error. */
  remote: typeof remote;
};

/** Describe the saved session of the stage. */
type Located = {
  /** Identify the native session. */
  session: string;

  /** Identify the native project, which owns the saved grants. */
  project: string;

  /** Describe the service that answered this call. */
  info: unknown;

  /** Give access to the claim of the session. */
  store: Pick<ReturnType<ReturnType<typeof operations>>, "claim">;
};

/** Describe the service information. */
const serviceAnswer = S.Struct({
  /** Identify the process of the service. */
  pid: S.Int,
});

/** Name one model of one provider. */
const model = S.Struct({
  /** Name the model within its provider. */
  id: S.String,

  /** Name the provider. */
  providerID: S.String,
});

/** Describe the effective agent. */
const agentAnswer = S.Struct({
  /** Name the agent. */
  id: S.String,

  /** Give the model that the agent fixes, if any. */
  model: S.optionalKey(model),
});

/** Describe a reply about one project. */
const locatedAnswer = S.Struct({
  /** Tell which project the reply describes. */
  location: S.Struct({
    /** Give the directory of the project. */
    directory: S.String,
  }),

  /** Hold the content, which has its own form. */
  data: S.Unknown,
});

/** Describe the answers that the gates judge. A reply in another form proves nothing. */
const sessionAnswers = S.Struct({
  /** List every loaded settings document and directory. */
  config: S.Array(
    S.Struct({
      /** Tell what the entry is. */
      type: S.Literals([
        /** One settings file or a remote document. */
        "document",
        /** One directory that the service searches. */
        "directory",
      ]),

      /** Give the absolute path. A remote document has none. */
      path: S.optionalKey(S.String),

      /** Give the settings of a document. */
      info: S.optionalKey(S.Unknown),
    }),
  ),

  /** List the active plugins. */
  plugins: S.Array(
    S.Struct({
      /** Name the plugin, if it has a name. */
      id: S.optionalKey(S.String),

      /** Describe the origin of its code. */
      source: S.Struct({
        /** Name the kind of origin. */
        type: S.String,
      }),
    }),
  ),

  /** List the configured MCP servers. */
  servers: S.Array(
    S.Struct({
      /** Name the server as the settings do. */
      name: S.String,

      /** Describe its connection. */
      status: S.Struct({
        /** Name the state of the connection. */
        status: S.String,
      }),
    }),
  ),

  /** List the native grants of the project. */
  saved: S.Array(
    S.Struct({
      /** Name the granted action. */
      action: S.String,

      /** Name the granted resource or pattern. */
      resource: S.String,
    }),
  ),

  /** List the skills that the service can load. */
  skills: S.Array(
    S.Struct({
      /** Name the skill. */
      id: S.String,

      /** Give the skill body. */
      content: S.String,
    }),
  ),

  /** Describe the effective agent. An absent key means that the service gave none. */
  agent: S.optionalKey(agentAnswer),

  /** Describe the session. */
  session: S.Struct({
    /** Name the agent of the session. */
    agent: S.optionalKey(S.String),

    /** Give the model of the session. */
    model: S.optionalKey(model),

    /** Identify the parent of a child session. */
    parentID: S.optionalKey(S.String),

    /** Describe the origin of a forked session. */
    fork: S.optionalKey(S.Unknown),

    /** List the session rules in their order. */
    permissions: S.optionalKey(
      S.Array(
        S.Struct({
          /** Name the action, or `*` for every action. */
          action: S.String,

          /** Name the resource, or `*` for every resource. */
          resource: S.String,

          /** Name the answer of the rule. */
          effect: S.String,
        }),
      ),
    ),
  }),

  /** Describe the context that the session sends to the model. */
  context: S.Struct({
    /** Identify the session of the context. */
    sessionID: S.String,

    /** Tell where the context comes from. */
    source: S.String,

    /** List the parts of the context. */
    parts: S.Array(
      S.Struct({
        /** Name the role of the part. */
        slot: S.String,

        /** Name the native origin of the part. */
        wire: S.String,

        /** Name the part. */
        title: S.String,

        /** Give the content of the part. */
        text: S.optionalKey(S.String),
      }),
    ),
  }),
});

/** Describe the native requests that wait for an answer. */
const waitingRequests = S.Array(
  S.Struct({
    /** Identify the request in its answer. */
    id: S.NonEmptyString,

    /** Name the action that the service asks about. */
    action: S.String,

    /** List the resources of the action. */
    resources: S.Array(S.String),

    /** Give native details of the request. */
    metadata: S.optionalKey(S.Record(S.String, S.Unknown)),

    /** Describe who asks. */
    source: S.optionalKey(
      S.Struct({
        /** Name the kind of the asking part. */
        type: S.String,
      }),
    ),
  }),
);

/** Refer to one waiting request. */
type WaitingRequest = (typeof waitingRequests.Type)[number];

/** Tell whether the reply names the process of the service. */
const isServiceAnswer = S.is(serviceAnswer);

/** Tell whether the reply describes an agent. */
const isAgentAnswer = S.is(agentAnswer);

/** Tell whether the reply names its project. */
const isLocatedAnswer = S.is(locatedAnswer);

/** Tell whether every answer has its expected form. */
const areSessionAnswers = S.is(sessionAnswers);

/** Tell whether the reply lists waiting requests. */
const areWaitingRequests = S.is(waitingRequests);

/** Read the process ID of the service. Without one, return NaN, which equals no approved ID. */
function processId(info: unknown) {
  return isServiceAnswer(info) ? info.pid : Number.NaN;
}

/** No usable reply arrived. A denial does not count, because it means that access has ended. */
function lacksAnswer({ reason }: RuntimeFailure) {
  return reason === "UnknownOutcome";
}

/** Report that the service gave no agent. */
function withoutAgent() {
  return Effect.succeed(undefined);
}

/**
 * Derive what each session of the route must keep.
 * @param route Approved route.
 * @returns The agent, the identity of the approval and the session rules.
 */
export function routeRestriction(route: RestrictedRoute) {
  return {
    agent: route.agent,
    profile: routeDigest(route),
    permissions: sessionPermissions(route),
  };
}

/**
 * Enforce one approved route around the sessions of the adapter.
 * @param route Approved route, which the caller must not change any more.
 * @param options Checkout and model of the adapter.
 * @param host Client, access rule, service check and transport of the adapter.
 * @returns The gates of the stage and the answers to its native requests.
 */
export function restrictedStage(route: RestrictedRoute, options: Options, host: Host) {
  const { directory, model: approvedModel } = options;

  const { client, canAccess, checkService, remote: bounded } = host;

  const { stage } = route.restriction;

  const location = {
    directory,
  };

  /** Resolve the checkout for comparisons. An unresolved path matches nothing that is approved. */
  function checkout() {
    return realPath(directory) ?? directory;
  }

  /** Judge the files that the described service would load. This contacts nothing. */
  function startupEvidence(info: unknown) {
    return activationEvidence(route, directory, processId(info));
  }

  /** Describe why the stage must stop at a gate, or return nothing when it passes. */
  function refusalAt(gate: Gate, evidence: readonly ControlEvidence[]) {
    const decision = decideRestriction(route.restriction, evidence, gate);

    if (decision.admitted) {
      return undefined;
    }

    return new RuntimeFailure({
      reason: "Denied",
      blockers: decision.blockers,
    });
  }

  /** Stop the call unless the stage passes the gate. */
  const requirePass = Effect.fn(function* (gate: Gate, evidence: readonly ControlEvidence[]) {
    const refusal = refusalAt(gate, evidence);

    if (refusal) {
      return yield* refusal;
    }
  });

  /** Refuse a service before anything opens the project. */
  const admit = Effect.fn(function* (info: unknown) {
    yield* requirePass("activation", startupEvidence(info));
  });

  /** Ask again which process answers during a creation, and refuse it like `admit`. */
  const readmit = Effect.fn(function* (target: Target) {
    const info = yield* checkService(target, "create");

    yield* admit(info);
  });

  /** Tell whether the described service may open the project. This contacts nothing. */
  function mayOpenProject(info: unknown) {
    return refusalAt("activation", startupEvidence(info)) === undefined;
  }

  /** Require only the approved process, for a call that needs no proof of the settings. */
  const admitProcess = Effect.fn(function* (info: unknown) {
    // A route without a service approves no process. The failure names neither process.
    if (route.service?.pid !== processId(info)) {
      return yield* uncertain;
    }
  });

  /** Send one request under the access rule of its operation and the common deadline. */
  function send<A>(whileAllowed: GuardedRead, request: (signal: AbortSignal) => Promise<A>) {
    /** Check access around the request. */
    function sendGuarded(signal: AbortSignal) {
      /** Send the request once. */
      function sendOnce() {
        return request(signal);
      }

      return whileAllowed(sendOnce);
    }

    return bounded(sendGuarded);
  }

  /** Read something about the project and require that the reply describes the checkout. */
  const readLocated = Effect.fn(function* (
    whileAllowed: GuardedRead,
    request: (signal: AbortSignal) => Promise<unknown>,
  ) {
    const reply = yield* send(whileAllowed, request);

    if (!isLocatedAnswer(reply)) {
      return yield* uncertain;
    }

    if (reply.location.directory !== directory) {
      return yield* uncertain;
    }

    return reply.data;
  });

  /** Request the loaded settings entries. */
  function requestSettings(signal: AbortSignal) {
    return client.config.get(
      {
        location,
      },
      {
        signal,
      },
    );
  }

  /** Request the active plugins. */
  function requestPlugins(signal: AbortSignal) {
    return client.plugin.list(
      {
        location,
      },
      {
        signal,
      },
    );
  }

  /** Request the configured servers with their connections. */
  function requestServers(signal: AbortSignal) {
    return client.mcp.list(
      {
        location,
      },
      {
        signal,
      },
    );
  }

  /** Request the skills with their bodies. */
  function requestSkills(signal: AbortSignal) {
    return client.skill.list(
      {
        location,
      },
      {
        signal,
      },
    );
  }

  /** Request the approved agent as the service configured it. */
  function requestAgent(signal: AbortSignal) {
    return client.agent.get(
      {
        agentID: route.agent,
        location,
      },
      {
        signal,
      },
    );
  }

  /** Read the effective agent. The service fails this request while it knows no such agent. */
  const readAgent = Effect.fn(function* (whileAllowed: GuardedRead) {
    const agent = yield* readLocated(whileAllowed, requestAgent);

    if (!isAgentAnswer(agent)) {
      return yield* uncertain;
    }

    return agent;
  });

  /** Require the approved agent, and not another one in its place, from the approved process. */
  const requireAgent = Effect.fn(function* (target: Target, whileAllowed: GuardedRead) {
    // Another process can take the address between two reads, and this read opens the project.
    yield* readmit(target);

    const agent = yield* readAgent(whileAllowed);

    if (agent.id !== route.agent) {
      return yield* uncertain;
    }
  });

  /** Refuse the stage because its agent never appeared. */
  function refuseUnlistedAgent() {
    return Effect.fail(
      new RuntimeFailure({
        reason: "Denied",
        blockers: [
          {
            stage,
            ...controlEvidence("agent", "agent", "Missing"),
          },
        ],
      }),
    );
  }

  /**
   * Wait for the agent, because the service configures it shortly after the project opens. A denied
   * process ends the wait at once.
   */
  function awaitAgent(target: Target, whileAllowed: GuardedRead) {
    return requireAgent(target, whileAllowed).pipe(
      Effect.retry({
        while: lacksAnswer,
        schedule: Schedule.spaced(100),
      }),
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: refuseUnlistedAgent,
      }),
    );
  }

  /** Ask the service for everything that the later gates judge. */
  const collect = Effect.fn(function* (
    { session: sessionID, project }: Located,
    whileAllowed: GuardedRead,
  ) {
    /** Request the grants that would answer a request in place of Tessera. */
    function requestGrants(signal: AbortSignal) {
      return client.permission.saved.list(
        {
          projectID: project,
        },
        {
          signal,
        },
      );
    }

    /** Request the session as it is now. */
    function requestSession(signal: AbortSignal) {
      return client.session.get(
        {
          sessionID,
        },
        {
          signal,
        },
      );
    }

    /** Request the live context, which includes private history. */
    function requestContext(signal: AbortSignal) {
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

    const requests = {
      // This reply names no directory. The gate compares the path of each entry instead.
      config: send(whileAllowed, requestSettings),
      plugins: readLocated(whileAllowed, requestPlugins),
      servers: readLocated(whileAllowed, requestServers),
      skills: readLocated(whileAllowed, requestSkills),
      saved: send(whileAllowed, requestGrants),
      agent: readAgent(whileAllowed).pipe(Effect.catchIf(lacksAnswer, withoutAgent)),
      session: send(whileAllowed, requestSession),
      context: send(whileAllowed, requestContext),
    };

    // Without a separate value the compiler loses the failure type of these requests.
    const answering = Effect.all(requests, {
      concurrency: "unbounded",
    });

    const { agent, ...answers } = yield* answering;

    // Without its key the agent counts as missing, which the gate reports as a finding.
    const observed: unknown = agent
      ? {
          ...answers,
          agent,
        }
      : answers;

    if (!areSessionAnswers(observed)) {
      return yield* uncertain;
    }

    if (observed.context.sessionID !== sessionID) {
      return yield* uncertain;
    }

    return observed;
  });

  /** Judge every control from fresh answers of the service and from the files. */
  const judgeSession = Effect.fn(function* (
    gate: Gate,
    located: Located,
    whileAllowed: GuardedRead,
  ) {
    const answers = yield* collect(located, whileAllowed);

    // The file is read after the answers, so that a change during the requests still counts.
    const observed: Observed = {
      ...answers,
      approved: approvedDocument(route),
    };

    yield* requirePass(gate, [
      ...startupEvidence(located.info),
      ...effectiveEvidence(route, approvedModel, checkout(), observed),
    ]);
  });

  /** Claim the session only if the files still pass at the moment of the claim. */
  function claim({ store, session, info }: Located, permit: SubmissionGuard) {
    let refusal:
      /** The files no longer pass. */
      | RuntimeFailure
      /** The files pass, or nothing has judged them yet. */
      | undefined;

    /** Judge the files last, because the guard before them can wait for a lock. */
    const permitWithFiles = Effect.fn(function* () {
      // A guard that refuses keeps its audit entry, so this is no failure.
      if (!(yield* permit)) {
        return false;
      }

      refusal = refusalAt("activation", startupEvidence(info));

      // The guard has permitted a claim that does not happen, so a failure rolls back its writes.
      if (refusal) {
        return yield* refusal;
      }

      return true;
    });

    /** Report the refusal of the files, which the transaction hides as an unknown outcome. */
    function explainFailure(failure: RuntimeFailure) {
      return refusal ?? failure;
    }

    return store.claim(session, permitWithFiles()).pipe(Effect.mapError(explainFailure));
  }

  /** The route permits this read, and the current access rule still does. */
  function permitsRead(target: Target, request: WaitingRequest) {
    const decision = decideRead(route, checkout(), request);

    // Every answer asks the access rule, and asks it last, so that nothing separates the two.
    return canAccess(target, "read") && decision === "once";
  }

  /** Answer one request once. A lost reply stays unknown until the next observation. */
  function answer(
    target: Target,
    sessionID: string,
    request: WaitingRequest,
    whileAllowed: GuardedRead,
  ) {
    /** Decide and reply without waiting in between. */
    function reply(signal: AbortSignal) {
      const decision = permitsRead(target, request) ? "once" : "reject";

      return client.permission.reply(
        {
          sessionID,
          requestID: request.id,
          decision,
        },
        {
          signal,
        },
      );
    }

    return send(whileAllowed, reply);
  }

  /**
   * Judge the running stage again, then answer each waiting request. The last argument fails once
   * a cancellation is saved, so that no reply lets a cancelled stage go on.
   */
  const resume = Effect.fn(function* (
    target: Target,
    located: Located,
    whileAllowed: GuardedRead,
    requireUncancelled: Effect.Effect<void, RuntimeFailure>,
  ) {
    yield* judgeSession("resume", located, whileAllowed);

    const sessionID = located.session;

    /** Request everything that waits for an answer in this session. */
    function requestWaiting(signal: AbortSignal) {
      return client.permission.list(
        {
          sessionID,
        },
        {
          signal,
        },
      );
    }

    const requests: unknown = yield* send(whileAllowed, requestWaiting);

    if (!areWaitingRequests(requests)) {
      return yield* uncertain;
    }

    for (const request of requests) {
      // Another client can cancel at any time, so nothing else may wait between this and the reply.
      yield* requireUncancelled;

      yield* answer(target, sessionID, request, whileAllowed);
    }
  });

  /** Accept a finished session only with fresh proof of every control and only permitted reads. */
  const confirmResult = Effect.fn(function* (
    located: Located,
    messages: readonly unknown[],
    whileAllowed: GuardedRead,
  ) {
    yield* judgeSession("resume", located, whileAllowed);

    // Another client can answer a waiting request, which passing settings do not show. The model
    // writes absolute paths below the directory that the service opened, which can be a link.
    if (!hasPermittedCalls(route, directory, messages)) {
      return yield* uncertain;
    }
  });

  /** Judge everything before the only prompt of the session. */
  function admitSubmission(located: Located, whileAllowed: GuardedRead) {
    return judgeSession("submission", located, whileAllowed);
  }

  /** Remove the approved instructions that the service itself added to the history. */
  function ownMessages(messages: readonly unknown[]) {
    return withoutLoadedInstructions(route, checkout(), messages);
  }

  return {
    startupEvidence,
    admit,
    readmit,
    admitProcess,
    mayOpenProject,
    awaitAgent,
    admitSubmission,
    claim,
    resume,
    confirmResult,
    ownMessages,
  };
}
