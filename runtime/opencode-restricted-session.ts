import { Effect, Schedule, Schema as S } from "effect";
import type { openCodeAnswers } from "./opencode-answers.ts";
import { requireAuthenticated } from "./opencode-authentication.ts";
import { suppliedCounts } from "./opencode-instructions.ts";
import {
  decideRead,
  effectiveEvidence,
  hasForbiddenCall,
  isUnfinished,
  sessionPermissions,
  withoutLoadedInstructions,
  type AnsweredCall,
  type Observed,
} from "./opencode-restrictions.ts";
import {
  activationEvidence,
  approvedDocument,
  controlEvidence,
  otherProcessEvidence,
  realPath,
  routeDigest,
  settingAt,
  type RestrictedRoute,
} from "./opencode-settings.ts";
import type { assignment, GuardedRead, Options, remote } from "./opencode.ts";
import {
  otherProcess,
  uncertain,
  unknownOperationOutcome,
  type operations,
  type SubmissionGuard,
} from "./operations.ts";
import {
  decideRestriction,
  findingFor,
  type ControlEvidence,
  type Decision,
  type Gate,
} from "./restrictions.ts";
import { RuntimeFailure, type Target } from "./runtime.ts";

/** List the failed findings that the restriction excused at a passed gate. */
export type Gaps = Extract<
  Decision,
  {
    /** Only a passed gate has gaps. */
    readonly admitted: true;
  }
>["gaps"];

/** Borrow what the adapter owns, so that every request keeps its rules and limits. */
type Host = Pick<
  ReturnType<typeof assignment>,
  /** Send requests with the credentials of the adapter. */
  | "client"
  /** Ask the current access rule without a failure. */
  | "canAccess"
  /** Ask which service answers without opening the project. */
  | "checkService"
  /** Read every message of a session again. */
  | "readHistory"
> & {
  /** Bound one request and hide its transport error. */
  remote: typeof remote;

  /** Keep the calls that this adapter permitted, also for a later process. */
  answers: ReturnType<typeof openCodeAnswers>;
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

/** Describe the session together with the history that the caller has just read. */
type ReadSession = {
  /** Locate the session and the service that answered. */
  readonly saved: Located;

  /** Hold every message as the service listed it. */
  readonly messages: readonly unknown[];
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

  /** Name the variant, if the service states one. */
  variant: S.optionalKey(S.String),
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

        /** Tell where the part comes from. */
        ref: S.Struct({
          /** Name the kind of the part. */
          kind: S.String,

          /** Name the source within the kind. The tool definitions have none. */
          source: S.optionalKey(S.String),
        }),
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

        /** Identify the message that holds the asking call. */
        messageID: S.optionalKey(S.String),

        /** Identify the asking call within its message. */
        id: S.optionalKey(S.String),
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

/**
 * The service may still be about to list the agent. Another process or version at its address never
 * becomes the admitted one, so waiting for it would only hide that failure behind a missing agent.
 */
function mayStillListAgent(failure: RuntimeFailure) {
  return lacksAnswer(failure) && failure !== otherProcess;
}

/** Report that the service gave no agent. */
function withoutAgent() {
  return Effect.succeed(undefined);
}

/** Refuse the stage and name what blocks it. */
function denialOf(blockers: NonNullable<RuntimeFailure["blockers"]>) {
  return new RuntimeFailure({
    reason: "Denied",
    blockers,
  });
}

/** Identify the call that asks. Without both names no record could prove its answer later. */
function requestedCall({ source }: WaitingRequest):
  /** The call of one message. */
  | AnsweredCall
  /** The request leaves the call open. */
  | undefined {
  const messageID = source?.messageID;

  const callID = source?.id;

  if (messageID === undefined) {
    return undefined;
  }

  if (callID === undefined) {
    return undefined;
  }

  return {
    messageID,
    callID,
  };
}

/** The message claims to show instructions, whatever its form. */
function showsInstructions(message: unknown) {
  return settingAt(message, "metadata", "instruction") !== undefined;
}

/** The part of an approval that selects a variant of its model. */
type VariantChoice = Pick<
  RestrictedRoute,
  /** Name the variant. An absent one equals `default`. */
  "variant"
>;

/**
 * Keep only the approved variant, so that it can stand beside a model.
 * @param choice Approval that can name a variant.
 * @returns The variant, or no key at all if the approval names none.
 */
export function variantField({ variant }: VariantChoice): VariantChoice {
  return variant === undefined
    ? {}
    : {
        variant,
      };
}

/**
 * Add the approved variant to a model.
 * @param model Model that the caller has selected.
 * @param choice Approval that can name a variant.
 * @returns A copy of the model with the variant, or with no such key if the approval names none.
 */
export function withVariant(model: Options["model"], choice: VariantChoice) {
  return {
    ...model,
    ...variantField(choice),
  };
}

/**
 * Derive what each session of the route must keep.
 * @param route Approved route.
 * @returns The agent, the variant, the identity of the approval and the session rules.
 */
export function routeRestriction(route: RestrictedRoute) {
  return {
    agent: route.agent,
    ...variantField(route),
    profile: routeDigest(route),
    permissions: sessionPermissions(route),
  };
}

/**
 * Enforce one approved route around the sessions of the adapter.
 * @param route Approved route, which the caller must not change any more.
 * @param options Service, checkout, model and gap receiver of the adapter.
 * @param host Client, access rule, service check, transport and saved answers of the adapter.
 * @returns The gates of the stage and the answers to its native requests.
 */
export function restrictedStage(route: RestrictedRoute, options: Options, host: Host) {
  const { baseUrl, directory } = options;

  const { client, canAccess, checkService, readHistory, remote: bounded, answers } = host;

  const { stage } = route.restriction;

  const approvedModel = withVariant(options.model, route);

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

    return decision.admitted ? undefined : denialOf(decision.blockers);
  }

  /** Stop the call unless the stage passes the gate, and return what the restriction excused. */
  const requirePass = Effect.fn(function* (gate: Gate, evidence: readonly ControlEvidence[]) {
    const decision = decideRestriction(route.restriction, evidence, gate);

    if (!decision.admitted) {
      return yield* denialOf(decision.blockers);
    }

    return decision.gaps;
  });

  /** Tell the receiver of the caller what a passed gate did not prove, also if that is nothing. */
  const discloseGaps = Effect.fn(function* (gate: Gate, gaps: Gaps) {
    const { disclose } = options;

    if (disclose) {
      return yield* Effect.try({
        /** Hand the gaps over once. */
        try: function handOver() {
          disclose(gate, gaps);
        },
        // The error of the receiver stays private.
        catch: unknownOperationOutcome,
      });
    }

    // A gap that nobody has taken must stop the call.
    if (gaps.length > 0) {
      return yield* uncertain;
    }
  });

  /** Refuse the described process unless the files that it would load pass. */
  function judgeStart(info: unknown) {
    return requirePass("activation", startupEvidence(info));
  }

  /**
   * Refuse a service before anything opens the project. The files are judged on both sides of the
   * anonymous request: before it, so that an unfit service gets no request, and after it, because
   * they can change while it is on its way. The gaps of the second judgement go to the receiver of
   * the caller, and the call fails if that receiver fails or if nobody takes a gap.
   */
  const admit = Effect.fn(function* (
    info: unknown,
    confirmAccess: Effect.Effect<void, RuntimeFailure>,
  ) {
    yield* judgeStart(info);

    yield* requireAuthenticated(baseUrl, options.fetch ?? fetch, stage, bounded);

    const gaps = yield* judgeStart(info);

    // No guarded read covers the anonymous request, and access can end during it.
    yield* confirmAccess;

    yield* discloseGaps("activation", gaps);
  });

  /** Describe one piece of evidence as a finding of this stage. */
  function stageFinding(evidence: ControlEvidence) {
    return findingFor(stage, evidence);
  }

  /** Refuse a process that is not the admitted one. No option of the restriction excuses it. */
  function refuseOtherProcess() {
    return denialOf(otherProcessEvidence().map(stageFinding));
  }

  /**
   * Judge the files again, then require the process that `admit` has passed in the same call. A route
   * without a service names no process, and the password was proven only for the admitted one. The
   * caller keeps that process, because one stage serves several calls at the same time.
   */
  const judgeAgain = Effect.fn(function* (info: unknown, admitted: unknown) {
    const gaps = yield* judgeStart(info);

    // An unreadable process ID equals none, not even itself. A route with a service has refused
    // another process above, so no blocker appears twice.
    if (processId(info) !== processId(admitted)) {
      return yield* refuseOtherProcess();
    }

    return gaps;
  });

  /**
   * Judge the process and its files again after the claim, once `admit` has passed in the same call.
   * This sends no second anonymous request. The last argument is the service information that has
   * passed. The gaps go to the receiver of the caller, and the call fails if that receiver fails or
   * if nobody takes a gap.
   */
  const admitAfterClaim = Effect.fn(function* (info: unknown, admitted: unknown) {
    const gaps = yield* judgeAgain(info, admitted);

    yield* discloseGaps("activation", gaps);
  });

  /**
   * Ask again which process answers, and judge it and its files. This belongs to the gate that
   * `admit` has passed with the given information in the same call, so it discloses nothing.
   */
  const recheckProcess = Effect.fn(function* (target: Target, action: string, admitted: unknown) {
    const info = yield* checkService(target, action);

    yield* judgeAgain(info, admitted);
  });

  /** Ask again during a creation, because another process can take the address meanwhile. */
  function recheckCreation(target: Target, admitted: unknown) {
    return recheckProcess(target, "create", admitted);
  }

  /** Ask again during an observation, whose judgement of the session takes several requests. */
  function recheckObservation(target: Target, { info }: Located) {
    return recheckProcess(target, "observe", info);
  }

  /** Tell whether the described service may open the project. This contacts nothing. */
  function mayOpenProject(info: unknown) {
    return refusalAt("activation", startupEvidence(info)) === undefined;
  }

  /**
   * Require the approved process, for a call that needs no proof of the settings, and return its ID.
   * A route without a service names no process, so there only an unreadable ID is refused.
   */
  const admitProcess = Effect.fn(function* (info: unknown) {
    const answering = processId(info);

    const approved = route.service?.pid ?? answering;

    // An unreadable ID equals none, not even itself. The failure names neither process.
    if (answering !== approved) {
      return yield* otherProcess;
    }

    return answering;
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

  /** Require the approved agent, and not another one in its place, from the admitted process. */
  const requireAgent = Effect.fn(function* (
    target: Target,
    admitted: unknown,
    whileAllowed: GuardedRead,
  ) {
    // Another process can take the address between two reads, and this read opens the project.
    yield* recheckCreation(target, admitted);

    const agent = yield* readAgent(whileAllowed);

    if (agent.id !== route.agent) {
      return yield* uncertain;
    }
  });

  /** Refuse the stage because its agent never appeared. */
  function refuseUnlistedAgent() {
    return Effect.fail(denialOf([findingFor(stage, controlEvidence("agent", "agent", "Missing"))]));
  }

  /**
   * Wait for the agent, because the service configures it shortly after the project opens. A denied
   * process and another version end the wait at once with their own failure. Only the process of the
   * given service information can pass.
   */
  function awaitAgent(target: Target, admitted: unknown, whileAllowed: GuardedRead) {
    return requireAgent(target, admitted, whileAllowed).pipe(
      Effect.retry({
        while: mayStillListAgent,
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

    const { agent, ...others } = yield* answering;

    // Without its key the agent counts as missing, which the gate reports as a finding.
    const observed: unknown = agent
      ? {
          ...others,
          agent,
        }
      : others;

    if (!areSessionAnswers(observed)) {
      return yield* uncertain;
    }

    if (observed.context.sessionID !== sessionID) {
      return yield* uncertain;
    }

    return observed;
  });

  /** Count the root instructions in a payload. Without a payload nothing is counted. */
  function suppliedField(payload?: string): Pick<Observed, "supplied"> {
    return payload === undefined
      ? {}
      : {
          supplied: suppliedCounts(route, checkout(), payload),
        };
  }

  /**
   * Judge every control from fresh answers of the service and from the files. Only a submission has
   * a payload, whose copies of the root instructions count beside the loaded ones. The gaps go to
   * the receiver of the caller, and the call fails if that receiver fails or if nobody takes a gap.
   */
  const judgeSession = Effect.fn(function* (
    gate: Gate,
    located: Located,
    whileAllowed: GuardedRead,
    payload?: string,
  ) {
    const reported = yield* collect(located, whileAllowed);

    // The files are read after the answers, so that a change during the requests still counts.
    const observed: Observed = {
      ...reported,
      approved: approvedDocument(route),
      ...suppliedField(payload),
    };

    const gaps = yield* requirePass(gate, [
      ...startupEvidence(located.info),
      ...effectiveEvidence(route, approvedModel, checkout(), observed),
    ]);

    yield* discloseGaps(gate, gaps);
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

    // Every permission asks the access rule, and asks it last, so that nothing separates the two.
    return canAccess(target, "read") && decision === "once";
  }

  /**
   * Answer one request once, and record the call if the service took a permission for it. A lost
   * reply leaves no record, so its session can never complete.
   */
  const answer = Effect.fn(function* (
    target: Target,
    sessionID: string,
    request: WaitingRequest,
    whileAllowed: GuardedRead,
  ) {
    const call = requestedCall(request);

    let permitted:
      /** The service took the permission for this call. */
      | AnsweredCall
      /** The request was refused, or nothing shows that the reply arrived. */
      | undefined;

    /** Return the call only if it is known and the route and the access rule permit its read. */
    function permittedCall() {
      // A request without a known call is refused in any case, so nobody asks the access rule.
      if (!call) {
        return;
      }

      return permitsRead(target, request) ? call : undefined;
    }

    /** Decide and reply without waiting in between. */
    async function reply(signal: AbortSignal) {
      const candidate = permittedCall();

      await client.permission.reply(
        {
          sessionID,
          requestID: request.id,
          decision: candidate ? "once" : "reject",
        },
        {
          signal,
        },
      );

      permitted = candidate;
    }

    const replying = Effect.gen(
      /** Send the reply and record the permission that the service took. */
      function* replyAndRecord() {
        const sent = yield* Effect.exit(send(whileAllowed, reply));

        // Access can end right after the service took the permission. The read happens all the same,
        // so its record comes before that denial.
        if (permitted) {
          yield* answers.record(target.operationId, sessionID, permitted);
        }

        yield* sent;
      },
    );

    // An interruption in between would lose the record of a read that happens all the same. The
    // reply keeps its deadline, but a slow database delays the interruption until it has answered.
    yield* Effect.uninterruptible(replying);
  });

  /**
   * Remove the approved instructions that the service itself added to the history. Any other message
   * that claims to show instructions leaves the outcome unknown. It is no denial, because a denial
   * would also keep the stage from being stopped.
   */
  const ownMessages = Effect.fn(function* (messages: readonly unknown[]) {
    const others = withoutLoadedInstructions(route, checkout(), messages);

    if (others.some(showsInstructions)) {
      return yield* new RuntimeFailure({
        reason: "UnknownOutcome",
        blockers: [findingFor(stage, controlEvidence("instructions", "context", "Unprovable"))],
      });
    }

    return others;
  });

  /**
   * Refuse a history with a call that could have acted without an answer of this adapter. Only a
   * running session has calls that can still be refused.
   */
  const requireOwnCalls = Effect.fn(function* (
    target: Target,
    { saved, messages }: ReadSession,
    isStillOpen?: typeof isUnfinished,
  ) {
    const answered = yield* answers.answered(target.operationId, saved.session);

    // The model writes absolute paths below the directory that the service opened, which can be a
    // link, so the real path would not match them.
    if (hasForbiddenCall(route, directory, messages, answered, isStillOpen)) {
      return yield* uncertain;
    }
  });

  /** List the requests that wait for an answer in the session. */
  const listWaiting = Effect.fn(function* (
    { session: sessionID }: Located,
    whileAllowed: GuardedRead,
  ) {
    /** Request everything that waits in this session. */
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

    return requests;
  });

  /**
   * Read the history again and judge the calls of the running session. A call that another client
   * permitted after the last read shows only here.
   */
  const requireFreshCalls = Effect.fn(function* (
    target: Target,
    saved: Located,
    whileAllowed: GuardedRead,
  ) {
    const history = yield* readHistory(saved.session, whileAllowed);

    const messages = yield* ownMessages(history);

    const read = {
      saved,
      messages,
    };

    yield* requireOwnCalls(target, read, isUnfinished);
  });

  /**
   * Judge the running stage and its calls again, then answer each waiting request. Before the first
   * answer the admitted process must still be the one that answers. The history is read and judged
   * again before every answer, because another client can permit a call at any time. The last
   * argument fails once a cancellation is saved, so that no reply lets a cancelled stage go on.
   */
  const resume = Effect.fn(function* (
    target: Target,
    read: ReadSession,
    whileAllowed: GuardedRead,
    requireUncancelled: Effect.Effect<void, RuntimeFailure>,
  ) {
    const { saved } = read;

    yield* judgeSession("resume", saved, whileAllowed);

    yield* requireOwnCalls(target, read, isUnfinished);

    const requests = yield* listWaiting(saved, whileAllowed);

    // The judgement took several requests, and an answer must not reach another process.
    if (requests.length > 0) {
      yield* recheckObservation(target, saved);
    }

    const sessionID = saved.session;

    for (const request of requests) {
      // The answer before this one took time too. Only a short window before the reply remains.
      yield* requireFreshCalls(target, saved, whileAllowed);

      // Another client can cancel at any time, so nothing else may wait between this and the reply.
      yield* requireUncancelled;

      yield* answer(target, sessionID, request, whileAllowed);
    }
  });

  /**
   * Accept a finished session only with fresh proof of every control and only answered reads. At the
   * end the admitted process must still be the one that answers, because it gave every proof.
   */
  const confirmResult = Effect.fn(function* (
    target: Target,
    read: ReadSession,
    whileAllowed: GuardedRead,
  ) {
    yield* judgeSession("resume", read.saved, whileAllowed);

    // Another client can answer a waiting request, which passing settings do not show.
    yield* requireOwnCalls(target, read);

    yield* recheckObservation(target, read.saved);
  });

  /** Judge everything before the only prompt of the session, whose exact text is the payload. */
  function admitSubmission(located: Located, whileAllowed: GuardedRead, payload: string) {
    return judgeSession("submission", located, whileAllowed, payload);
  }

  return {
    startupEvidence,
    admit,
    admitAfterClaim,
    recheckCreation,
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
