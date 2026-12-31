import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Clock, Context, Effect, Layer, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { legacyAdapter } from "../core/binding.ts";
import { type InputType, matchesParts, type Part } from "../core/input.ts";
import { OperationId } from "../core/vocabulary.ts";
import { jsonDigest, sha256 } from "../digest.ts";
import { agentContract, type Executor, type Place, type Registration } from "./adapters.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  RuntimeFailure,
  Sessions,
  takesInputs,
  Target,
  type InputPart,
  type Media,
  type ObservationResult,
  type Offer,
} from "./runtime.ts";
import { createAccessPolicy } from "./access-policy.ts";
import { type ChildLimits, checkedLimits, judgeChildren } from "./child-limits.ts";
import { correlation, namesDispatch } from "./history.ts";
import { requireDirectTransport } from "./local-transport.ts";
import { openCodeAnswers } from "./opencode-answers.ts";
import { attemptState, bindBackgroundWork } from "./opencode-background.ts";
import { openCodeDecisions } from "./opencode-decisions.ts";
import { restrictedCancellation } from "./opencode-restricted-cancel.ts";
import {
  restrictedStage,
  routeRestriction,
  withVariant,
  type Gaps,
} from "./opencode-restricted-session.ts";
import { realPath, routeDigest, type RestrictedRoute } from "./opencode-settings.ts";
import { stopWork } from "./opencode-stop.ts";
import { bindUsageReport, sessionUsage, UsageReport } from "./opencode-usage.ts";
import {
  hasSavedEnd,
  observeWork,
  provesEnd,
  recordedSessions,
  requireUncancelled,
  turnUnit,
  workLimit,
} from "./opencode-work.ts";
import {
  isSubmittedTo,
  keepDenial,
  openCodeStore,
  operations,
  otherProcess,
  uncertain,
  type SubmissionGuard,
} from "./operations.ts";
import { decideRecovery, type RecoveryFact, type SavedBinding } from "./recovery.ts";
import type { Gate } from "./restrictions.ts";
import { ownWorkHistory } from "./work-history.ts";
import { workStore } from "./work-store.ts";
import type { WorkDecision } from "./work.ts";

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

  /**
   * Optionally override the global fetch function for OpenCode requests. It must add no
   * credentials itself, because a restricted stage also probes the service without them.
   */
  fetch?: typeof fetch;

  /**
   * Restrict the stage to an approved route. The adapter then refuses whatever it cannot prove.
   * An absent key leaves the stage unrestricted.
   */
  restricted?: RestrictedRoute;

  /**
   * Receive what a passed gate of the restricted route did not prove, because the restriction
   * excuses it. These judgements call it, also with an empty list: the one before a call opens the
   * project, the one of the process after the claim, and each one of the whole session. The claim
   * itself, a repeated judgement of the process during a creation or an observation, and a
   * cancellation do not.
   *
   * The receiver is synchronous, so nobody waits for a promise that it returns. A call ends with an
   * unknown outcome if the receiver throws, or if there is a gap and no receiver. Without a route
   * nobody calls it.
   */
  disclose?: (gate: Gate, gaps: Gaps) => void;

  /**
   * Allow direct child sessions within these limits, which count for all children of an attempt
   * together. Observing the stage stops its work once a limit is reached. An absent key allows no
   * child session. A restricted route excludes this key, because it decides about children itself.
   */
  children?: ChildLimits;

  /**
   * Offer the questions and permission requests that a session holds open. A project with a saved
   * grant then gets no new session, because OpenCode would run a granted tool without asking. An
   * absent key offers nothing and reads no grants. A restricted route makes this key void, because
   * it decides about permissions itself.
   */
  decisions?: true;
};

/** List what the adapter offers. The probe, the declared support and each submission share it. */
const capabilities = Object.freeze([
  "loadSession",
  "dispatch",
  "observe",
  "requestCancellation",
  sessionUsage.capability,
]);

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
export type Work = {
  /** Supply the target whose session the runtime should observe or cancel. */
  target: Target;
  /** Identify the OpenCode session to observe or cancel. */
  session: string;
  /** List the inputs that the prompt was sent with. An empty list counts as an absent key. */
  inputs?: readonly Part[];
};

/**
 * Bound a service request without disclosing transport errors.
 * @param call - Operation receiving a signal for caller cancellation or the 15-second deadline.
 * @returns An effect preserving the shared denial and the failure for another process. It maps every
 * other failure to an unknown outcome.
 */
export function remote<A>(call: (signal: AbortSignal) => Promise<A>) {
  /** Call the service with caller cancellation and a 15-second timeout. */
  function callWithDeadline(signal: AbortSignal) {
    return call(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
  }

  /** Keep the two failures that callers recognize by identity and classify others as uncertain. */
  function serviceFailure(error: unknown) {
    if (error === denied) {
      return denied;
    }

    return error === otherProcess ? otherProcess : uncertain;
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

  /** Name the approved variant of the model. Without it the service uses its default. */
  variant?: string;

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

/**
 * Refuse the described service before anything opens the project. The second argument fails once
 * access has ended. An admission that waits runs it before it tells anybody what it has found.
 */
export type Admission = (
  info: unknown,
  confirmAccess: Effect.Effect<void, RuntimeFailure>,
) => Effect.Effect<void, RuntimeFailure>;

/** What is known about the end of an attempt when somebody asks to cancel it. */
export type KnownEnd =
  /** This read proves the end. */
  | "finished now"
  /** A saved record proves the end, but nobody can read the work now. */
  | "finished earlier"
  /** Nothing proves the end. */
  | "unfinished";

/** Judge a service while it creates the session of a restricted stage. */
type CreationGate = {
  /** Judge the service information, which is all that has been requested so far. */
  admit: Admission;

  /**
   * Ask again which process answers, judge its files and refuse another process than the admitted
   * one. This opens no project, sends no anonymous request and discloses nothing.
   */
  recheckCreation: (target: Target, admitted: unknown) => Effect.Effect<void, RuntimeFailure>;

  /**
   * Open the project and wait until the service knows the agent of the session. The process is
   * judged again before each read and must stay the admitted one.
   */
  awaitAgent: (
    target: Target,
    admitted: unknown,
    whileAllowed: GuardedRead,
  ) => Effect.Effect<void, RuntimeFailure>;
};

/** Continue without a check or a request. */
function passGate() {
  return Effect.void;
}

/** Stages without an approved route pass every gate. */
const openGate: CreationGate = {
  admit: passGate,
  recheckCreation: passGate,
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

/**
 * Select the model of a new session. Only an approved route adds a variant. The saved binding keeps
 * the model without it, because the profile of the route already covers the variant.
 */
function sessionModel(model: Options["model"], restriction?: Restriction) {
  return restriction ? withVariant(model, restriction) : model;
}

/** The project has no saved grant. An unreadable reply does not prove that. */
function provesNoGrant(grants: unknown) {
  return Array.isArray(grants) && grants.length === 0;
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

/**
 * Tell whether a host always belongs to this machine. No name counts, not even `localhost`, because
 * the machine can resolve it to another address.
 * @param host Host in the form of a parsed URL, so an IPv6 address stands in brackets.
 * @returns True only for an address in 127.0.0.0/8 and for `[::1]`.
 */
export function isLoopbackHost(host: string) {
  // A domain name can also start with these digits, so the host must be an address.
  const isLoopbackAddress = isIPv4(host) && host.startsWith("127.");

  return isLoopbackAddress || host === "[::1]";
}

/**
 * Refuse a restricted stage on another machine or behind a proxy, without repeating the address in
 * the error. The process ID and the files that prove the settings belong to this machine. The caller
 * has already checked that the URL is a bare origin.
 */
function requireLocalService(baseUrl: string, route?: RestrictedRoute) {
  if (!route) {
    return;
  }

  if (!isLoopbackHost(new URL(baseUrl).hostname)) {
    throw Error("Expected a loopback service origin for a restricted stage");
  }

  requireDirectTransport(baseUrl, process.env);
}

/** The fields of a session record that recovery reads. */
type SessionAnswer = {
  /** Receive the native ID. A fork never has the one of its origin. */
  readonly id: string;

  /** Receive the place of the session. */
  readonly location?:
    /** OpenCode names a place. */
    | {
        /** Receive the directory in which the session works. */
        readonly directory: string;
      }
    /** The record has no place. */
    | undefined;

  /** Receive what a client attached to the session. A fork has a copy of it. */
  readonly metadata?: unknown;
};

/** Recognize metadata that names an operation. Other keys may stand beside it. */
const namesOperation = S.is(
  S.Struct({
    /** Identify the operation that the session was created for. */
    operation: OperationId,
  }),
);

/** Read the directory. Leave the key out if the record has none. */
function directoryField({ location }: SessionAnswer): Pick<RecoveryFact, "directory"> {
  const directory = location?.directory;

  if (directory === undefined) {
    return {};
  }

  return {
    directory,
  };
}

/** Read the operation. Leave the key out if the metadata names none in the form of Tessera. */
function operationField({ metadata }: SessionAnswer): Pick<RecoveryFact, "operationId"> {
  if (!namesOperation(metadata)) {
    return {};
  }

  return {
    operationId: metadata.operation,
  };
}

/**
 * Translate a session record of OpenCode into the fields that recovery compares.
 * @param answer Session as the service describes it.
 * @returns Only what OpenCode says. It knows no checkout, candidate or adapter of Tessera.
 */
export function sessionRecoveryFact(answer: SessionAnswer): RecoveryFact {
  return {
    source: "opencode",
    event: "reconnect",
    session: answer.id,
    ...directoryField(answer),
    ...operationField(answer),
  };
}

/** Report the checkout of the assignment, which OpenCode does not know. */
function assignedCheckout(checkout: string): RecoveryFact {
  return {
    source: "tessera",
    event: "reconnect",
    checkout,
  };
}

/** Count the session as unfinished, because its identity alone must never release the lease. */
function unfinishedWork({ session }: SavedBinding): WorkDecision {
  return {
    decision: "wait",
    keys: [session],
  };
}

/** Tell whether the shared rule takes the session for the saved one. */
function isSavedSession(
  saved: SavedBinding,
  checkout: string,
  answer:
    /** The service described a session. */
    | SessionAnswer
    /** The reply was empty, although the client declares a session. */
    | undefined,
) {
  if (!answer) {
    return false;
  }

  const reports = [assignedCheckout(checkout), sessionRecoveryFact(answer)];

  const { attach } = decideRecovery(saved, reports, unfinishedWork(saved));

  return attach === "reattach";
}

/**
 * Tell whether two paths lead to the same existing place.
 * @param first Absolute path, which can lead through links.
 * @param second Path to compare with it.
 * @returns False also when either path cannot be resolved, because then nothing proves the place.
 */
function isSamePlace(first: string, second: string) {
  const place = realPath(first);

  return place !== undefined && place === realPath(second);
}

/**
 * Common service, project and operation fences for dedicated OpenCode sessions. Only the checked
 * copy of the limits allows child sessions, and only the copied route requires that the project is
 * the checkout. The keys in the options alone do neither.
 */
export function assignment(
  options: Options,
  sql: SqlClient.SqlClient,
  restriction?: Restriction,
  children?: ChildLimits,
  route?: RestrictedRoute,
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

  // A restricted stage judges the saved grants at its own gates.
  const offersDecisions = options.decisions === true && restriction === undefined;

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

    /** Report any service other than OpenCode 2.5.1 as another process. */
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
        throw otherProcess;
      }

      return info;
    }

    return remote(requireSupportedVersion);
  }

  /** Bind the saved operation of a target to everything that this assignment fixes. */
  function ledger(target: Target, project: string) {
    const research = restriction ? researchBinding(project, restriction.profile) : undefined;

    return bind(target, baseUrl, directory, model, research);
  }

  /**
   * The project of a restricted stage is not its checkout. A `core.worktree` in `.git/config` moves
   * the project of OpenCode 2.5.1 to another directory, while the location still names the checkout.
   */
  function isForeignProject(projectDirectory: string) {
    return route !== undefined && !isSamePlace(directory, projectDirectory);
  }

  /** Verify access, the service and the project, then describe them with the target's store. */
  const check = Effect.fn(function* (
    target: Target,
    action: string,
    admit: Admission = openGate.admit,
  ) {
    // Reading the location runs the project's plugins, so refuse an unfit service first.
    const info = yield* checkService(target, action);

    // The admission can wait for the service, and its blockers are private once access has ended.
    yield* withholdFailure(admit(info, confirm(target, action)), target, action);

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

        if (isForeignProject(location.project.directory)) {
          throw uncertain;
        }

        return location.project.id;
      },
    );

    return {
      info,
      project,
      store: ledger(target, project),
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

    /** Describe the session that the ledger holds for the target. */
    function savedBinding(expectedId: string): SavedBinding {
      return {
        adapter: legacyAdapter,
        operationId: target.operationId,
        session: expectedId,
        checkout: target.workspace,
        directory,
      };
    }

    /** Refuse a changed session even when the host still recognizes its stored identifier. */
    function violatesSessionRequirements(expectedId: string) {
      // The rule compares only the operation of the metadata, so the whole is compared below.
      return (
        !isSavedSession(savedBinding(expectedId), workspace, session) ||
        session.model?.id !== model.id ||
        session.model.providerID !== model.providerID ||
        session.revert !== undefined ||
        violatesRestriction() ||
        session.projectID !== project ||
        !namesDispatch(target, session.metadata)
      );
    }

    if (violatesSessionRequirements(sessionID)) {
      return yield* uncertain;
    }

    // Only the usage report needs these numbers, so unreadable ones must not fail the lookup.
    const usage: unknown = {
      cost: session.cost,
      tokens: session.tokens,
    };

    return {
      ...saved,
      info,
      store,
      project,
      outcome: session.outcome,
      isFork: session.fork !== undefined,
      usage,
    };
  });

  /** Refuse a project with a saved grant, because a granted tool runs without a request. */
  const refuseSavedGrants = Effect.fn(function* (target: Target, projectID: string) {
    const whileAllowed = guard(target, "create");

    const grants = yield* remote(
      /** Fetch the grants that any client of the service has saved for the project. */
      function fetchSavedGrants(signal) {
        /** Request the saved grants. */
        function requestGrants() {
          return client.permission.saved.list(
            {
              projectID,
            },
            {
              signal,
            },
          );
        }

        return whileAllowed(requestGrants);
      },
    );

    if (!provesNoGrant(grants)) {
      return yield* denied;
    }
  });

  /** Reserve and create the target's session, then store and return its verified ID. */
  const create = Effect.fn(function* (target: Target, gate: CreationGate = openGate) {
    // Only the process that passes here may create the session.
    const { info, store, project } = yield* check(target, "create", gate.admit);

    const awaiting = gate.awaitAgent(target, info, guard(target, "create"));

    // The wait can end between two guarded reads, so its refusal needs its own access check.
    yield* withholdFailure(awaiting, target, "create");

    // Before the reservation, so that the operation can start once the grant is removed.
    if (offersDecisions) {
      yield* refuseSavedGrants(target, project);
    }

    // A lost creation reply must leave a durable reservation that prevents a second session.
    yield* withholdFailure(store.reserve, target, "create");

    // The reservation can wait so long that another process takes the address. A refusal here keeps
    // the operation spent on purpose, because a reservation is never reclaimed.
    yield* withholdFailure(gate.recheckCreation(target, info), target, "create");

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
            model: sessionModel(model, restriction),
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
    ledger,
    create,
    locate,
    readHistory,
  };
}

/** One file of a prompt in the form that OpenCode takes. */
type PromptFile = {
  /** Hold the type and the content as a data URL, so that OpenCode opens no path. */
  uri: string;

  /** Name the file by its position. The name reveals nothing about its origin. */
  name: string;
};

/** The inputs of one prompt, prepared before the claim so that nothing follows it but the request. */
type Attachments = {
  /** Hold the files in the order of delivery. */
  readonly files: PromptFile[];

  /** Name the parts that the receipt has to keep. */
  readonly parts: readonly Part[];
};

/** A prompt of text alone. */
const noAttachments: Attachments = {
  files: [],
  parts: [],
};

/** Name the ending of a delivered file by its type. */
const fileEndings: Readonly<Record<InputType, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "application/pdf": "pdf",
};

/** Encode one input without changing its bytes. */
function encodeFile({ type, bytes }: InputPart, index: number): PromptFile {
  const content = Buffer.from(bytes).toString("base64");

  return {
    uri: `data:${type};base64,${content}`,
    name: `input-${index + 1}.${fileEndings[type]}`,
  };
}

/** Name one input without its bytes. */
function describePart({ digest, type }: InputPart): Part {
  return {
    digest,
    type,
  };
}

/** Encode the inputs of a submission and name the parts that must arrive. */
function encodeInputs(inputs: readonly InputPart[]): Attachments {
  return {
    files: inputs.map(encodeFile),
    parts: inputs.map(describePart),
  };
}

/** Tell whether an input has the bytes that its digest names. */
function hasClaimedBytes({ digest, bytes }: InputPart) {
  return sha256(bytes) === digest;
}

/** The files field of a prompt. */
type FilesField = {
  /** Hold the files in the order of delivery. The key is absent for a prompt of text alone. */
  files?: PromptFile[];
};

/** Keep the key out of a prompt without inputs, so that its body stays as it always was. */
function filesField({ files }: Attachments): FilesField {
  return files.length
    ? {
        files,
      }
    : {};
}

/** Accept only the exact encoding of some bytes, because decoding alone skips foreign characters. */
function isBase64(text: string) {
  return Buffer.from(text, "base64").toString("base64") === text;
}

/** One file that OpenCode kept for a prompt. */
const keptFile = S.Struct({
  /** Hold the content. */
  data: S.String.check(S.makeFilter(isBase64)),

  /** Name the media type. */
  mime: S.String,
});

/** Recognize a prompt whose every file is readable. */
const isPromptWithFiles = S.is(
  S.Struct({
    /** Hold the files in their order. */
    files: S.Array(keptFile),
  }),
);

/** Recognize a receipt that repeats what the service kept of the prompt. */
const isPromptReceipt = S.is(
  S.Struct({
    /** Hold the prompt, which is checked separately. */
    payload: S.Unknown,
  }),
);

/** Identify one kept file by the digest of its content. */
function identifyFile({ data, mime }: typeof keptFile.Type): Part {
  return {
    digest: sha256(Buffer.from(data, "base64")),
    type: mime,
  };
}

/** Tell whether a kept prompt has exactly the expected files. A damaged one counts as different. */
function keepsParts(expected: readonly Part[], prompt: unknown) {
  return isPromptWithFiles(prompt) && matchesParts(expected, prompt.files.map(identifyFile));
}

/** Tell whether a receipt confirms the parts of its prompt. A prompt of text alone has none. */
function confirmsParts(expected: readonly Part[], receipt: unknown) {
  if (!expected.length) {
    return true;
  }

  return isPromptReceipt(receipt) && keepsParts(expected, receipt.payload);
}

/** Recognize the entry that OpenCode leaves when a summary replaces earlier messages. */
const isCompaction = S.is(
  S.Struct({
    /** Tell a summary from the messages of the session. */
    type: S.Literal("compaction"),
  }),
);

/** Tell a message of the session from a summary. */
function isNoCompaction(message: unknown) {
  return !isCompaction(message);
}

/**
 * Leave the summaries out for an attempt with expected inputs, because the reader of the history
 * refuses them. The judgement of the inputs looks for them in the whole history. Any other
 * attempt keeps them.
 */
function readableMessages(messages: readonly unknown[], expected: readonly Part[]) {
  return expected.length ? messages.filter(isNoCompaction) : messages;
}

/** The messages that show what became of the inputs. */
type InputEvidence = {
  /** Hold every message as the service listed it. */
  readonly messages: readonly unknown[];

  /** Hold the checked messages of the attempt, which begin with its prompt. */
  readonly ownMessages: readonly unknown[];
};

/** Tell whether the model kept exactly the expected inputs until the end of the attempt. */
function keptInputs(expected: readonly Part[], { messages, ownMessages }: InputEvidence) {
  // A summary holds a note in place of each image, so the later answers never saw the image.
  return !messages.some(isCompaction) && keepsParts(expected, ownMessages.at(0));
}

/**
 * Fail a completed attempt that worked without its exact inputs. Every other state stays, because
 * it claims no result.
 */
function judgeInputs(
  status: ObservationResult,
  expected: readonly Part[],
  evidence: InputEvidence,
): ObservationResult {
  if (!expected.length) {
    return status;
  }

  if (status.state !== "completed") {
    return status;
  }

  return keptInputs(expected, evidence) ? status : failedObservation();
}

/**
 * Wait this many milliseconds between two requests. A project that is loading lists no model at
 * first, then those of OpenCode, and its own models last.
 */
const modelListPause = 250;

/** Give up after this time, so that a project without the model cannot hold up a submission. */
const modelListWait = "5 seconds";

/** Name the media types behind each kind of input that OpenCode declares. Text needs none. */
const mediaTypes = new Map<string, readonly InputType[]>([
  ["image", ["image/png", "image/jpeg"]],
  ["pdf", ["application/pdf"]],
]);

/** Describe a list of models. Its entries are checked where one of them is used. */
const modelList = S.Struct({
  /** Say for which project the list holds. */
  location: S.Struct({
    /** Name its directory. */
    directory: S.String,
  }),

  /** Hold the models. The list is empty while the project is loading. */
  data: S.Array(S.Unknown),
});

/** Describe one listed model with the fields that decide about inputs. */
const listedModel = S.Struct({
  /** Identify the model within its provider. */
  id: S.String,

  /** Identify the provider. */
  providerID: S.String,

  /** Say what the model can do. */
  capabilities: S.Struct({
    /** Name the kinds of input that it takes. */
    input: S.Array(S.String),
  }),

  /** Hold its limits in tokens. */
  limit: S.Struct({
    /** Count the tokens of the window. */
    context: S.Finite,

    /** Count the tokens that one answer can have. */
    output: S.Finite,
  }),
});

/** Receive a listed model whose relevant fields are checked. */
type ListedModel = typeof listedModel.Type;

/** Refuse a reply that is no list of models. */
const isModelList = S.is(modelList);

/** Refuse a model that lacks a field that counts. */
const isListedModel = S.is(listedModel);

/** Read the models of a project, or nothing if the reply is unclear or is about another one. */
function modelsOf(directory: string, reply: unknown) {
  if (!isModelList(reply)) {
    return undefined;
  }

  return reply.location.directory === directory ? reply.data : undefined;
}

/** Tell whether the project may still be loading, because it does not list the model yet. */
function isUnlisted(model: ListedModel | undefined) {
  return model === undefined;
}

/** Stand for a project that did not list the model in time. */
function noModel(): Effect.Effect<undefined> {
  return Effect.succeed(undefined);
}

/** Find the selected model, or nothing if the list lacks it or describes it unclearly. */
function findModel(models: readonly unknown[], { id, providerID }: Options["model"]) {
  /** The entry describes the selected model of the selected provider. */
  function isSelected(entry: unknown): entry is ListedModel {
    return isListedModel(entry) && entry.id === id && entry.providerID === providerID;
  }

  return models.find(isSelected);
}

/** List the media types behind one declared kind of input. An unknown kind adds none. */
function typesOfKind(kind: string) {
  return mediaTypes.get(kind) ?? [];
}

/** Translate the declaration of a model into the terms of the contract. */
function describeMedia({ capabilities: declared, limit }: ListedModel): Media {
  return {
    types: declared.input.flatMap(typesOfKind),
    context: limit.context,
    output: limit.output,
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

  /**
   * Reauthorize at the transport boundary and require a receipt from the claimed session. The
   * outcome is uncertain if the receipt lacks an input, because the prompt was sent all the same.
   */
  const sendPrompt = Effect.fn(function* (
    target: Target,
    session: string,
    payload: string,
    attachments: Attachments = noAttachments,
  ) {
    const receipt = yield* remote(
      /** Reauthorize dispatch and send the prompt with target metadata to the session. */
      function sendSessionPrompt(signal) {
        authorize(target, "dispatch");

        return client.session.prompt(
          {
            sessionID: session,
            text: payload,
            metadata: correlation(target),
            ...filesField(attachments),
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

    if (!confirmsParts(attachments.parts, receipt)) {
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
 * reconciliation, cancellation, and the usage report. A route in the copied approval restricts all
 * of them. Limits for children act on the session at its creation and on its work at each
 * observation.
 */
function adapter(
  options: Options,
  sql: SqlClient.SqlClient,
  permit: SubmissionGuard,
  { restricted: route, children }: Approval,
) {
  const assigned = assignment(options, sql, route && routeRestriction(route), children, route);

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
      readHistory,
      remote,
      answers: openCodeAnswers(sql),
    });

  /** Add the startup evidence of a restricted stage. Any other offer stays without the key. */
  function startupObservations(info: unknown): Pick<Offer, "observations"> {
    return stage
      ? {
          observations: stage.startupEvidence(info),
        }
      : {};
  }

  /** Name the restriction that this adapter enforces. Any other offer stays without the key. */
  function enforcedRestriction(): Pick<Offer, "restriction"> {
    return route
      ? {
          restriction: route.restriction,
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

    if (!isSubmittedTo(saved, session)) {
      return yield* uncertain;
    }

    return saved;
  });

  /** Receive a submitted session that was found and checked. */
  type LocatedWork = Effect.Success<ReturnType<typeof locateWork>>;

  /** Read the messages of the prompted session and their history; reject an invalid one. */
  const readPrompted = Effect.fn(function* ({ target, session, inputs = [] }: Work) {
    const messages = yield* readHistory(session, guard(target, "observe"));

    const stageMessages = stage ? yield* stage.ownMessages(messages) : messages;

    const ownMessages = readableMessages(stageMessages, inputs);

    const history = ownWorkHistory(target, ownMessages);
    if (!history) {
      return yield* uncertain;
    }

    return {
      messages,
      ownMessages,
      history,
    };
  });

  /** Return the history that one read of the prompted session proves. */
  function promptedHistory({ history }: Effect.Success<ReturnType<typeof readPrompted>>) {
    return history;
  }

  /** Read the located session and keep it beside what it proves. */
  const readWork = Effect.fn(function* (work: Work, saved: LocatedWork) {
    const prompted = yield* readPrompted(work);

    return {
      saved,
      ...prompted,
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
      latestHistory: readPrompted(work).pipe(Effect.map(promptedHistory)),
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
    attempt: Attempt,
    { state }: ObservationResult,
  ) {
    if (!stage) {
      return;
    }

    const whileAllowed = guard(target, "observe");

    /** Tell whether the stage still works and nobody has cancelled it. */
    function mayResume() {
      return state === "running" && !attempt.cancelled;
    }

    if (mayResume()) {
      const checking = withholdFailure(requireUncancelled(store, target), target, "observe");

      const resuming = stage.resume(target, attempt, whileAllowed, checking);

      yield* withholdFailure(resuming, target, "observe");
    }

    // Any other end gives no result, so it needs no proof.
    if (state === "completed") {
      const confirming = stage.confirmResult(target, attempt, whileAllowed);

      yield* withholdFailure(confirming, target, "observe");
    }

    // `resume` saves its last answer behind every guarded request, and access can end meanwhile.
    yield* confirm(target, "observe");
  });

  /**
   * Claim the session for its only prompt. The lookup has judged only the startup controls of a
   * restricted stage, so the stage must pass its submission gate before the claim. The claim can
   * wait without a bound, and meanwhile another process can take the address or the session can
   * change. The stage therefore asks again which process answers and judges the session again. Both
   * judgements count the root instructions in the payload, which must be the text of the prompt.
   * The caller must send the prompt next, with nothing in between.
   */
  const claimSession = Effect.fn(function* (
    target: Target,
    saved: NonNullable<Effect.Success<ReturnType<typeof locate>>>,
    payload: string,
  ) {
    if (!stage) {
      yield* saved.store.claim(saved.session, permit);

      return;
    }

    const whileAllowed = guard(target, "dispatch");

    // A refusal here does not spend the operation.
    yield* stage.admitSubmission(saved, whileAllowed, payload);

    yield* stage.claim(saved, permit);

    // The guard of the claim can wait so long that another process takes the address. The next
    // judgement sends requests that open the project, so the process must be proven before it.
    const info = yield* checkService(target, "dispatch");

    yield* stage.admitAfterClaim(info, saved.info);

    const current = {
      ...saved,
      info,
    };

    // The session can change during the same wait. A refusal after the claim leaves the session
    // without a prompt, so a later `submit` of the same work sends nothing.
    yield* stage.admitSubmission(current, whileAllowed, payload);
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

  /**
   * List the models of the project once. The request opens the project, so a restricted stage judges
   * the answering process directly before it.
   */
  const listModels = Effect.fn(function* (target: Target) {
    const info = yield* checkService(target, "dispatch");

    if (stage) {
      const admitting = stage.admit(info, confirm(target, "dispatch"));

      yield* withholdFailure(admitting, target, "dispatch");
    }

    const whileAllowed = guard(target, "dispatch");

    const reply = yield* remote(
      /** Send the request under the common deadline. */
      function fetchModels(signal) {
        /** Request the models that the project can use. */
        function requestModels() {
          return client.model.list(
            {
              location: {
                directory: options.directory,
              },
            },
            {
              signal,
            },
          );
        }

        return whileAllowed(requestModels);
      },
    );

    const models = modelsOf(options.directory, reply);

    if (!models) {
      return yield* uncertain;
    }

    return models;
  });

  /** Look for the selected model once. */
  const readSelected = Effect.fn(function* (target: Target) {
    const models = yield* listModels(target);

    return findModel(models, options.model);
  });

  /** Ask until the project lists the selected model, or return nothing after the wait. */
  function awaitSelected(target: Target) {
    return readSelected(target).pipe(
      Effect.repeat({
        while: isUnlisted,
        schedule: Schedule.spaced(modelListPause),
      }),
      Effect.timeoutOrElse({
        duration: modelListWait,
        orElse: noModel,
      }),
    );
  }

  /** Report what the selected model takes, or nothing if the project does not list it. */
  const readMedia = Effect.fn(function* (target: Target) {
    const selected = yield* awaitSelected(target);

    // Access can end during a pause, which no guarded read covers.
    yield* confirm(target, "dispatch");

    return selected ? describeMedia(selected) : undefined;
  });

  /**
   * Check the inputs of a submission and encode them. A refusal does not spend the operation, so
   * the caller must do this before the claim. Text alone needs no request.
   */
  const prepareInputs = Effect.fn(function* (target: Target, inputs: readonly InputPart[]) {
    if (!inputs.length) {
      return noAttachments;
    }

    if (!inputs.every(hasClaimedBytes)) {
      return yield* denied;
    }

    // The caller could change the bytes during a later wait, so nothing separates check and copy.
    const attachments = encodeInputs(inputs);

    const media = yield* readMedia(target);

    if (!takesInputs(media, attachments.parts)) {
      return yield* denied;
    }

    return attachments;
  });

  const dispatch = Dispatch.of({
    media: readMedia,

    /** Claim an empty, unsubmitted session, send the prompt, and verify its receipt. */
    submit: Effect.fn(function* ({ target, session, payload, hard, enabled, inputs = [] }) {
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

      // This can wait for the models, so the session is proven empty only after it.
      const attachments = yield* prepareInputs(target, inputs);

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

      yield* withholdFailure(claimSession(target, saved, payload), target, "dispatch");

      // A lost transport reply must not let a second submission claim the same session.
      yield* sendPrompt(target, session, payload, attachments);
    }),
  });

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

  /** Read the end of a restricted stage on a service that the admission has judged. */
  const readEnd = Effect.fn(function* (work: Work, admit: Admission) {
    const saved = yield* locateWork(work, admit);

    const attempt = yield* observeAttempt(work, saved);

    return observedEnd(attempt);
  });

  const cancellation =
    stage &&
    restrictedCancellation(stage, {
      ...assigned,
      directory: options.directory,
      remote,
      readEnd,
      recallEnd,
    });

  /** Tell what is known about the end of the work. A restricted stage has its own way to it. */
  const endOfWork = Effect.fn(function* (work: Work) {
    if (cancellation) {
      return yield* cancellation.knownEnd(work);
    }

    const saved = yield* locateWork(work);

    return yield* knownEnd(work, saved);
  });

  /**
   * Save the cancellation unless every end is saved already, and tell which of the two holds.
   * An attempt of an older version may not have a turn to carry the cancellation yet.
   */
  const saveCancellation = Effect.fn(function* (work: Work) {
    const { target } = work;

    yield* enrollTurn(work, "requestCancellation");

    // The store asks for the right again, because it can end during the wait for the record.
    const cancelling = store.cancel(target, {
      confirmAccess: confirm(target, "requestCancellation"),
      hasEnded: provesEnd,
    });

    return yield* withholdFailure(cancelling, target, "requestCancellation");
  });

  /**
   * Save the cancellation of unfinished work and tell whether this call may confirm it. The answer
   * is no for work that nobody can read now and whose every end was saved earlier, also if the
   * attempt carries a cancellation. For other work the store decides. It judges the saved ends only
   * without a saved cancellation, so a repeated call may confirm the stop although every end is
   * saved.
   */
  const cancelUnfinished = Effect.fn(function* (work: Work, end: KnownEnd) {
    if (end !== "unfinished") {
      return false;
    }

    const answer = yield* saveCancellation(work);

    return answer === "cancelled";
  });

  /**
   * Name the sessions that the attempt has recorded, or none if the record cannot be read. A stop
   * goes on without them, because OpenCode can still place the sessions. A denial stays one.
   */
  const recallSessions = Effect.fn(function* (target: Target) {
    const reading = recordedSessions(store, target);

    const guarded = withholdFailure(reading, target, "requestCancellation");

    const answer = yield* guarded.pipe(Effect.catch(keepDenial));

    return answer === "lost" ? [] : answer;
  });

  /**
   * Ask OpenCode to stop the work, also in the recorded children that OpenCode does not place. The
   * caller has saved the cancellation if there is one to save.
   */
  const requestStop = Effect.fn(function* ({ target, session }: Work) {
    const recorded = yield* recallSessions(target);

    const stopping = stopWork(workStopper(target, workReader(target)), session, recorded);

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

  /**
   * Cancel work whose children reached a limit, unless every end is saved, and stop it. This needs
   * the same right as a cancellation.
   */
  const stopAtLimit = Effect.fn(function* (work: Work) {
    yield* confirm(work.target, "requestCancellation");

    // Saved before any stop request, because the reply to one can be lost. The answer does not
    // matter here, because the next read decides from the saved record.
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
   * stage is stopped here once its children reach a limit. Completed work whose inputs were changed,
   * dropped or summarized away is reported as failed.
   */
  const observe = Effect.fn(function* (work: Work) {
    const saved = yield* locateWork(work, stage?.admit);

    const observed = yield* observeAttempt(work, saved);

    const attempt = yield* enforceLimits(work, observed);

    const status = judgeInputs(attemptState(attempt), work.inputs ?? [], attempt);

    yield* proveControls(work.target, attempt, status);

    return status;
  });

  /**
   * Stop unfinished work and all of its background work. Work that this read proves finished gets
   * no request. If the work cannot be read completely, the requests are sent all the same, because
   * work that nobody can read could otherwise never be stopped. The cancellation is saved only while
   * an end is missing from the saved record, so that neither a lost read nor an old one turns a
   * finished attempt into a cancelled one. Without a saved cancellation the outcome stays unknown.
   */
  const cancel = Effect.fn(function* (work: Work) {
    const { target } = work;

    const end = yield* endOfWork(work);

    if (end === "finished now") {
      return yield* uncertain;
    }

    yield* confirm(target, "requestCancellation");

    // Saved before any stop request, because the reply to one can be lost.
    const mayConfirm = yield* cancelUnfinished(work, end);

    const answer = yield* requestStop(work);

    // Every end was saved before this request, by this client or by another one. The attempt keeps
    // its result, so no cancellation may be confirmed.
    if (!mayConfirm) {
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
          ...enforcedRestriction(),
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
    Context.add(UsageReport, bindUsageReport(assigned, stage?.admit)),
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

/** What a stage offers beside its lifecycle. */
type Offering = Pick<Options, "decisions">;

/** Copy the offer of pending decisions. A route has none, because it judges permissions itself. */
function copyOffering({ decisions, restricted }: Approval & Offering): Offering {
  const isOffered = decisions === true && restricted === undefined;

  return isOffered
    ? {
        decisions: true,
      }
    : {};
}

/** Identify the offer of a stage. A stage without one adds nothing. */
function identifyOffering({ decisions }: Offering): readonly string[] {
  return decisions ? ["decisions"] : [];
}

/**
 * Bind one assignment to OpenCode 2.5.1. The guard runs inside the submission transaction.
 * For a restricted stage it throws when the service is not on a loopback address. It also throws
 * when this process has a proxy and no exception covers the service, even where the runtime would
 * not use that proxy. It throws for limits for children that bound nothing or stand beside a
 * restricted route.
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
  /**
   * Each binding takes its own receiver of the gaps, like the access rule, so it is no part of the
   * identity. A gap without a receiver stops the call.
   */
  | "disclose"
>;

/** Read the live options. An approval that appears only later is not among them. */
function liveOptions({ headers, allow, fetch: send, disclose }: ServiceOptions): LiveOptions {
  return {
    headers,
    allow,
    ...(send
      ? {
          fetch: send,
        }
      : {}),
    ...(disclose
      ? {
          disclose,
        }
      : {}),
  };
}

/** List the place values in their recorded order, or nothing while the place is unknown. */
function placeIdentity(place?: Place) {
  return place ? [place.directory, place.workspace] : [];
}

/**
 * Register OpenCode 2.5.1 as an agent executor without contacting the service.
 * It throws when the service URL is not a bare origin. For a restricted stage it also throws when
 * the service is not on a loopback address, and when this process has a proxy and no exception
 * covers the service, even where the runtime would not use that proxy. It throws for limits for
 * children that bound nothing or stand beside a restricted route.
 * Registration fixes the URL, the model, the approved route, the limits for children and the offer
 * of pending decisions. Each binding takes the current headers, transport, access rule and receiver
 * of gaps. None of these is part of the identity.
 */
export function openCodeExecutor(options: ServiceOptions): Registration<Executor> {
  const { baseUrl } = options;

  // Copy the model, so a later change of the options cannot part the real target from its identity.
  const model = {
    ...options.model,
  };

  const approval = copyApproval(options);

  const offering = copyOffering(options);

  const stageIdentity = [...identifyApproval(approval), ...identifyOffering(offering)];

  // Bindings persist a digest of this URL, so a credential must never reach the identity.
  requireBareOrigin(baseUrl);

  requireLocalService(baseUrl, approval.restricted);

  /** Identify the service, model, approval and offer without credential headers. */
  function identity(place?: Place) {
    // Saved registration digests depend on this order, so a reordered list would block old runs.
    return [baseUrl, ...placeIdentity(place), model.providerID, model.id, ...stageIdentity];
  }

  /** Complete the options for the assigned place. */
  function optionsAt({ directory, workspace }: Place): Options {
    return {
      // Everything but the live options is fixed, so nothing can differ from the identity.
      ...liveOptions(options),
      ...approval,
      ...offering,
      baseUrl,
      model,
      directory,
      workspace,
    };
  }

  /** Build the OpenCode lifecycle services for the assigned place. */
  function bind(place: Place, permit: SubmissionGuard) {
    return openCode(optionsAt(place), permit);
  }

  /** Reach the pending decisions of one operation at the assigned place. */
  function decisions(place: Place, target: Target) {
    /** Give the decisions the same client, access rules and checks as the lifecycle services. */
    function bindDecisions(sql: SqlClient.SqlClient) {
      return openCodeDecisions(target, {
        ...assignment(optionsAt(place), sql),
        remote,
      });
    }

    return Effect.map(SqlClient.SqlClient, bindDecisions);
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
      ...(offering.decisions
        ? {
            decisions,
          }
        : {}),
    },
  };
}
