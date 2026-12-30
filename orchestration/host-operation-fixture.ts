import { Deferred, Effect } from "effect";
import { HostUnknown, type HostEvidence, type HostIntent } from "../core/host-operation.ts";
import { sha256 } from "../digest.ts";
import type { HostAdapter, HostAttempt, HostObservation, HostReply } from "./host-operation.ts";

/** Name the write that moves a ref from its expected value. */
const refUpdate = "ref.update";

/** Name the write that adds a comment without any condition. */
const commentCreate = "comment.create";

/** Name the installation, the host and the account that an adapter serves. */
type Account = Pick<
  HostAdapter,
  /** Name the installation. */
  | "installation"
  /** Supply the fingerprint of its registration. */
  | "settings"
  /** Name the API address. */
  | "apiRoot"
  /** Identify the account at that host. */
  | "principalId"
>;

/** Choose the account and the guarantees of the host. */
export type ControlledHostOptions = {
  /** Supply the installation, the address and the account that both adapters serve. */
  readonly account: Account;

  /** Supply the host's current time in milliseconds. The test decides when it advances. */
  readonly now: () => number;

  /** Choose how the host treats a repeated operation ID of a ref update. It is null by default. */
  readonly idempotencyMs?:
    /**
     * For this many milliseconds the host answers with the first effect and adds none.
     * An observation of the ref then reports the operation ID.
     */
    | number
    /** The host treats every request as a new one and stores no operation ID with the ref. */
    | null;

  /** Store the operation ID with each comment. It is not stored by default. */
  readonly storesOperation?: boolean;

  /**
   * Answer "absent" for an operation without an effect, and refuse each of its attempts up to the
   * highest observed one from then on, whenever it was sent. A later attempt is accepted.
   * By default the host lists the visible effects instead and accepts every attempt.
   */
  readonly finalAbsence?: boolean;

  /** Supply the step that both adapters take before a request. They have none by default. */
  readonly prepare?: Effect.Effect<void>;
};

/** Name the object that an effect belongs to. */
type Place = Pick<
  HostIntent,
  /** Select the repository that contains the object. */
  | "destination"
  /** Name the object within the repository. */
  | "locator"
>;

/** Record one request at the moment an adapter sends it, whether or not it arrives. */
export type SentRequest = {
  /** Name the action of the adapter that sent the request. */
  readonly action: string;

  /** Supply the operation ID that the request carries. */
  readonly operationId: string;

  /** Supply the number of the attempt that the request carries. */
  readonly attempt: number;
};

/** Record one effect as the host knows it, which can be more than an observation shows. */
export type LedgerEffect = {
  /** Name the kind of write that caused the effect. */
  readonly action: string;

  /** Identify the operation behind the effect, even if the host does not store its ID. */
  readonly operationId:
    /** A request with this operation ID caused the effect. */
    | string
    /** Somebody else caused the effect. */
    | null;

  /** Supply the host's time of the effect in milliseconds. */
  readonly at: number;

  /** Supply exactly what an observation reports about the effect. */
  readonly evidence: HostEvidence;
};

/** Hold everything that the host remembers. */
type Ledger = {
  /** List every request in the order in which it was sent. */
  readonly requests: SentRequest[];

  /** List every effect in the order in which the host acted. */
  readonly effects: LedgerEffect[];

  /** Map each ref to its current value. A missing entry is a ref that does not exist. */
  readonly refs: Map<string, string>;

  /** Map each operation reported as absent to its highest refused attempt. */
  readonly closed: Map<string, number>;
};

/** Let the host act on one request and answer it. */
type Act = Effect.Effect<HostReply>;

/** Decide whether and when a request arrives, and whether its reply comes back. */
type Delivery = (act: Act) => Effect.Effect<HostReply, HostUnknown>;

/** Share one ledger between both adapters and the controls of a test. */
type Host = {
  /** Supply the guarantees that the test chose. */
  readonly rules: Required<
    Omit<
      ControlledHostOptions,
      /** The account belongs to the adapters. */
      | "account"
      /** The step before a request belongs to the adapters. */
      | "prepare"
    >
  >;

  /** Supply the memory of the host. */
  readonly ledger: Ledger;

  /** Queue the faults for the next requests, one fault for each request. */
  readonly faults: Delivery[];
};

/** Describe one request that has arrived at the host. */
type Arrival = SentRequest & {
  /** Supply the write that the request asks for. */
  readonly intent: HostIntent;

  /** Supply the content. For a ref it is the new value as UTF-8 text. */
  readonly payload: Uint8Array;
};

/** Describe an effect before the host assigns its identifier and time. */
type Change = {
  /** Name the kind of write. */
  readonly action: string;

  /** Name the object that changes. */
  readonly place: Place;

  /** Identify the account that causes the effect. */
  readonly principalId: string;

  /** Supply the content of the effect. */
  readonly payload: Uint8Array;

  /** Identify the operation behind the effect, or null for somebody else. */
  readonly operationId: LedgerEffect["operationId"];

  /** Supply the operation ID that the host stores with the effect, or null to store none. */
  readonly storedId: HostEvidence["operationId"];
};

/** Identify an object across repositories, because two of them can use one locator. */
function placeKey({ destination, locator }: Place) {
  return JSON.stringify([destination.repositoryId, locator]);
}

/** Read the current value of a ref, or null when the ref does not exist. */
function refValue({ refs }: Ledger, place: Place) {
  return refs.get(placeKey(place)) ?? null;
}

/** Read the new value of a ref from the content of a request. */
function revisionFrom(payload: Uint8Array) {
  return new TextDecoder().decode(payload);
}

/** Describe an effect in the form that an observation reports. */
function evidenceFor(change: Change, effectId: string): HostEvidence {
  const { action, place, principalId, payload, storedId } = change;

  return {
    operationId: storedId,
    effectId,
    principalId,
    repositoryId: place.destination.repositoryId,
    locator: place.locator,
    revision: action === refUpdate ? revisionFrom(payload) : null,
    payloadDigest: sha256(payload),
  };
}

/** Add an effect to the ledger without any check, and move the ref if the effect has a revision. */
function addEffect({ rules, ledger }: Host, change: Change): LedgerEffect {
  const evidence = evidenceFor(change, `effect-${ledger.effects.length + 1}`);

  const effect = {
    action: change.action,
    operationId: change.operationId,
    at: rules.now(),
    evidence,
  };

  ledger.effects.push(effect);

  if (evidence.revision !== null) {
    ledger.refs.set(placeKey(change.place), evidence.revision);
  }

  return effect;
}

/** Answer a request with its effect. The adapter knows the ID, even if the host stores none. */
function replyWith({ evidence }: LedgerEffect, operationId: string): HostReply {
  return {
    ...evidence,
    operationId,
  };
}

/** Find the first effect of an operation while the host still recognizes its ID. */
function recognizedEffect({ rules, ledger }: Host, operationId: string) {
  if (rules.idempotencyMs === null) {
    return undefined;
  }

  const windowStart = rules.now() - rules.idempotencyMs;

  /** Match an effect of this operation that is younger than the window. */
  function isRecognized(effect: LedgerEffect) {
    return effect.operationId === operationId && effect.at > windowStart;
  }

  return ledger.effects.find(isRecognized);
}

/** Move a ref from its expected value, or repeat the first answer for a recognized ID. */
function updateRef(host: Host, arrival: Arrival): HostReply {
  const { action, intent, operationId, payload } = arrival;

  // Look for the first effect before comparing values, because that effect has moved the ref.
  const recognized = recognizedEffect(host, operationId);
  if (recognized) {
    return replyWith(recognized, operationId);
  }

  if (refValue(host.ledger, intent) !== intent.expected) {
    return "refused";
  }

  const effect = addEffect(host, {
    action,
    place: intent,
    principalId: intent.destination.principalId,
    payload,
    operationId,
    storedId: host.rules.idempotencyMs === null ? null : operationId,
  });

  return replyWith(effect, operationId);
}

/** Add a comment for every request, including a repeated one. */
function addComment(host: Host, arrival: Arrival): HostReply {
  const { action, intent, operationId, payload } = arrival;

  const effect = addEffect(host, {
    action,
    place: intent,
    principalId: intent.destination.principalId,
    payload,
    operationId,
    storedId: host.rules.storesOperation ? operationId : null,
  });

  return replyWith(effect, operationId);
}

/** Detect an attempt that the host has already reported as absent. */
function isClosed({ closed }: Ledger, { operationId, attempt }: Arrival) {
  const lastClosed = closed.get(operationId);

  return lastClosed !== undefined && attempt <= lastClosed;
}

/** Act on a request when it arrives, unless a later answer has already ruled out its effect. */
function receive(host: Host, arrival: Arrival): HostReply {
  if (isClosed(host.ledger, arrival)) {
    return "refused";
  }

  if (arrival.action === refUpdate) {
    return updateRef(host, arrival);
  }

  return addComment(host, arrival);
}

/** Detect an operation that caused no effect so far. */
function hasNoEffect({ effects }: Ledger, operationId: string) {
  /** Match an effect of this operation, whether or not the host stores its ID. */
  function belongsToOperation(effect: LedgerEffect) {
    return effect.operationId === operationId;
  }

  return !effects.some(belongsToOperation);
}

/** Select what an observation reports about an effect. */
function visibleEvidence({ evidence }: LedgerEffect) {
  return evidence;
}

/** List every effect of one kind on one object, whoever caused it. */
function visibleEffects({ effects }: Ledger, action: string, place: Place) {
  /** Match the kind of write, the repository and the object. */
  function isAtPlace({ action: kind, evidence }: LedgerEffect) {
    return (
      kind === action &&
      evidence.repositoryId === place.destination.repositoryId &&
      evidence.locator === place.locator
    );
  }

  return effects.filter(isAtPlace).map(visibleEvidence);
}

/** Close every attempt up to the given one. A lower number never reopens a closed attempt. */
function closeAttempts({ closed }: Ledger, operationId: string, attempt: number) {
  const lastClosed = closed.get(operationId) ?? attempt;

  closed.set(operationId, Math.max(lastClosed, attempt));
}

/** Answer an observation from the ledger, and close the attempts so far if absence is final. */
function answerObservation(
  { rules, ledger }: Host,
  action: string,
  { intent, operationId, attempt }: HostAttempt,
): HostObservation {
  /** The host promises that no attempt so far can still have an effect. */
  function isFinallyAbsent() {
    return rules.finalAbsence && hasNoEffect(ledger, operationId);
  }

  if (isFinallyAbsent()) {
    closeAttempts(ledger, operationId, attempt);

    return "absent";
  }

  return visibleEffects(ledger, action, intent);
}

/** Deliver a request and its reply without a fault. */
function deliver(act: Act) {
  return act;
}

/** Report a missing reply as an adapter would, without a cause. */
function missingReply() {
  return Effect.fail(new HostUnknown());
}

/** Lose a request on its way, so that the host never acts. */
function loseRequest(_act: Act) {
  return missingReply();
}

/** Lose the reply after the host acted. */
function loseReply(act: Act) {
  return Effect.andThen(act, missingReply());
}

/** Select the step before a request, and leave the field out if the test chose none. */
function preparationOf({ prepare }: ControlledHostOptions): Pick<
  HostAdapter,
  /** Get ready for one request. */
  "prepare"
> {
  if (prepare === undefined) {
    return {};
  }

  return {
    prepare,
  };
}

/** Build the adapter for one kind of write over the shared ledger. */
function adapterFor(
  host: Host,
  options: ControlledHostOptions,
  action: string,
  idempotencyMs: HostAdapter["idempotencyMs"],
): HostAdapter {
  const { installation, settings, apiRoot, principalId } = options.account;

  /** Send one request with the next queued fault. */
  function dispatch({ intent, operationId, attempt }: HostAttempt, payload: Uint8Array) {
    const request: SentRequest = {
      action,
      operationId,
      attempt,
    };

    /** Record the request when it leaves, because a lost one never reaches the host. */
    function send() {
      host.ledger.requests.push(request);

      /** Let the host act at the moment the request arrives. */
      function arrive() {
        return receive(host, {
          ...request,
          intent,
          payload,
        });
      }

      const delivery: Delivery = host.faults.shift() ?? deliver;

      return delivery(Effect.sync(arrive));
    }

    return Effect.suspend(send);
  }

  /** Read the ledger. No queued fault applies to an observation. */
  function observe(latest: HostAttempt) {
    /** Answer at the moment the observation runs. */
    function answer() {
      return answerObservation(host, action, latest);
    }

    return Effect.sync(answer);
  }

  return {
    action,
    installation,
    settings,
    apiRoot,
    principalId,
    idempotencyMs,
    ...preparationOf(options),
    dispatch,
    observe,
  };
}

/**
 * Ignore the accepted ID of a write, for a call that stores no operation.
 * @returns A step that does nothing.
 */
export function keepNothing(): Effect.Effect<void> {
  return Effect.void;
}

/** Hold one request in front of the host until the test lets it pass. */
export type RequestGate = {
  /** Wait until the request stands at the gate. The host has not acted yet. */
  readonly arrived: Effect.Effect<void>;

  /** Let the request pass, after which the host acts and replies. */
  readonly open: Effect.Effect<void>;
};

/** Hold one request that its sender has already given up. */
export type LateRequest = {
  /** Let the request arrive now, and receive the answer that its sender never sees. */
  readonly release: Effect.Effect<HostReply>;
};

/** Build the controls that queue a fault for one of the next requests. */
function faultControls({ faults }: Host) {
  /** Hold the next request at a gate, so that somebody else can act before the host does. */
  const holdNext = Effect.fn(function* () {
    const arrived = yield* Deferred.make<void>();

    const opened = yield* Deferred.make<void>();

    /** Report the request and wait for the gate before the host acts. */
    function waitAtGate(act: Act) {
      return Deferred.succeed(arrived, undefined).pipe(
        Effect.andThen(Deferred.await(opened)),
        Effect.andThen(act),
      );
    }

    faults.push(waitAtGate);

    const gate: RequestGate = {
      arrived: Deferred.await(arrived),
      open: Effect.asVoid(Deferred.succeed(opened, undefined)),
    };

    return gate;
  });

  /** Lose the reply of the next request, and keep the request itself on its way. */
  const delayNext = Effect.fn(function* () {
    const pending = yield* Deferred.make<Act>();

    /** Keep the request for its release and leave the sender without a reply. */
    function keepOnItsWay(act: Act) {
      return Effect.andThen(Deferred.succeed(pending, act), missingReply());
    }

    faults.push(keepOnItsWay);

    const late: LateRequest = {
      release: Effect.gen(
        /** Wait for the request if nobody has sent it, then let the host act on it. */
        function* arriveLate() {
          const act = yield* Deferred.await(pending);

          return yield* act;
        },
      ),
    };

    return late;
  });

  return {
    holdNext,
    delayNext,

    /** Lose the next request before the host acts. */
    loseNextRequest() {
      faults.push(loseRequest);
    },

    /** Lose the next reply after the host acted. */
    loseNextReply() {
      faults.push(loseReply);
    },
  };
}

/**
 * Build a remote host in memory with one adapter for refs and one for comments.
 * Both adapters share one ledger, which a test reads independently of any reply.
 * Each queued fault applies to one request of either adapter, in the order of the calls.
 */
export function controlledHost(options: ControlledHostOptions) {
  const { now, idempotencyMs = null, storesOperation = false, finalAbsence = false } = options;

  const host: Host = {
    rules: {
      now,
      idempotencyMs,
      storesOperation,
      finalAbsence,
    },
    ledger: {
      requests: [],
      effects: [],
      refs: new Map(),
      closed: new Map(),
    },
    faults: [],
  };

  const { ledger } = host;

  /**
   * Add an effect of somebody else with the given content. For a ref it also moves the ref.
   * Use the principal of the destination for another client that shares the account.
   */
  function addLookalike(intent: HostIntent, payload: Uint8Array, principalId: string) {
    return addEffect(host, {
      action: intent.action,
      place: intent,
      principalId,
      payload,
      operationId: null,
      storedId: null,
    });
  }

  /** Set a ref to its first value or back to an earlier one. The ledger gains no effect. */
  function moveRef(place: Place, revision: string) {
    ledger.refs.set(placeKey(place), revision);
  }

  /** Read the current value of a ref, or null when it does not exist. */
  function ref(place: Place) {
    return refValue(ledger, place);
  }

  return {
    ...faultControls(host),

    /** Supply the adapter for "ref.update". It enforces the expected value. */
    refs: adapterFor(host, options, refUpdate, idempotencyMs),

    /** Supply the adapter for "comment.create". It ignores the expected value. */
    comments: adapterFor(host, options, commentCreate, null),

    addLookalike,
    moveRef,
    ref,

    /** Copy the list of sent requests, including lost and late ones. */
    requests: (): readonly SentRequest[] => [...ledger.requests],

    /** Copy the list of effects, including those of somebody else. */
    effects: (): readonly LedgerEffect[] => [...ledger.effects],
  };
}
