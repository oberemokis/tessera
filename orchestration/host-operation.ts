import { Clock, Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import {
  decodeHostEvidence,
  decodeHostEvidenceList,
  decodeHostIntent,
  HostDenied,
  type HostConflict,
  type HostDenialEvent,
  type HostDenialReason,
  type HostEvidence,
  type HostIntent,
  type HostReceipt,
  type HostUnknown,
  type Ticket,
} from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  attribute,
  boundRepositories,
  hostInputDigest,
  ReadDenied,
  readsOriginal,
  savedInProject,
  type ExpectedCaller,
  type HostAuthority,
  type HostChecks,
  type ReadAuthority,
} from "../policies/host-write.ts";
import type { RepositoryRefusal } from "../runtime/repository-host.ts";

/**
 * Limit the milliseconds between the start of a mark and its request.
 * A sender that wakes up later must not send, because somebody else may have sent by then.
 */
export const sendWithinMs = 10_000;

/**
 * Limit the milliseconds between the start of a mark and a request that its adapter prepares.
 * The approval was checked for that mark, so a request must not leave long after it. The limit
 * covers the start of the write. An adapter that still asks the host during its write, as a Git
 * push does, adds its own deadline.
 */
export const prepareWithinMs = 30_000;

/** Ask for one remote write. */
export type HostCommand = HostAuthority & {
  /** Supply the exact bytes to send. Their digest must equal the one in the intent. */
  readonly payload: Uint8Array;
};

/** Receive a host's answer to one request. */
export type HostReply =
  /** The host acted and reports the effect. The adapter adds the operation ID of its request. */
  | HostEvidence
  /** The host rejected this request, so this request has no effect. */
  | "refused";

/** Receive what a host shows about an operation, independently of any reply. */
export type HostObservation =
  /** The host lists effects that could belong to the operation. An empty list proves nothing. */
  | readonly HostEvidence[]
  /**
   * No attempt up to the given number had an effect, and none of them can have one later.
   * This includes an attempt that its sender has not sent yet, so the host must refuse it on
   * arrival. A later observation with a lower number does not reopen an attempt. An adapter that
   * cannot enforce this returns the list instead.
   */
  | "absent";

/** Identify one attempt to send an operation. */
export type HostAttempt = {
  /** Describe the write. */
  readonly intent: HostIntent;

  /** Identify the operation. Every attempt carries the same value. */
  readonly operationId: string;

  /** Number the attempt. A later attempt of the same operation has a higher number. */
  readonly attempt: number;
};

/**
 * Store the effect that the host named in an accepted answer, before anything else is read. It never
 * fails and settles nothing. An effect that could not be stored is lost if the process stops, if
 * the caller is interrupted before the settlement, or if the settlement fails.
 */
export type KeepAccepted = (effectId: string) => Effect.Effect<void>;

/** Translate one kind of write for one host. It never repeats a request on its own. */
export type HostAdapter = {
  /** Name the action of the intents that this adapter accepts. */
  readonly action: string;

  /** Name the installation that this adapter was built for. */
  readonly installation: string;

  /** Supply the fingerprint of the registration that this adapter was built from. */
  readonly settings: string;

  /** Name the API address that every request and every observation of this adapter uses. */
  readonly apiRoot: string;

  /** Identify the account at that host whose credential this adapter uses. */
  readonly principalId: string;

  /**
   * State for how many milliseconds the host answers a repeated operation ID with its first effect.
   * The value already excludes the time that one request can take.
   */
  readonly idempotencyMs:
    /** The host recognizes a repeated operation ID for this long. */
    | number
    /** The host treats every request as a new one. */
    | null;

  /**
   * Get ready for one request without asking the host. It has no time limit and never fails;
   * `dispatch` reports what went wrong.
   */
  readonly prepare?: Effect.Effect<void>;

  /**
   * Send one request. The host itself enforces the expected revision of the intent.
   * An adapter that asks the host anything first runs `mayStillSend` as its last check, and nothing
   * that waits comes between the answer and the write. For `false` it sends nothing and answers
   * "refused", unless a write of the same delivery has started before.
   *
   * An adapter that reads anything after an accepted answer runs `keepAccepted` first if no later
   * observation can attribute the effect. A stored effect is still known if the caller or the
   * process stops during that read.
   */
  readonly dispatch: (
    attempt: HostAttempt,
    payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
    keepAccepted: KeepAccepted,
  ) => Effect.Effect<HostReply, HostUnknown>;

  /** Look for the effect of every attempt up to this one. It causes no effect of its own. */
  readonly observe: (latest: HostAttempt) => Effect.Effect<HostObservation, HostUnknown>;
};

/** Run one step in a transaction of its own. It is blocked inside a caller's transaction. */
type StoreStep<A, E = never> = Effect.Effect<
  A,
  /** The step refuses for a reason of its own. */
  | E
  /** The database fails, so nothing is known to be committed. */
  | SqlError
  /** The step runs inside a transaction or on a restored copy. */
  | Blocked,
  SqlClient.SqlClient
>;

/** Keep operations across restarts. Every step commits before it returns. */
export type HostStore = {
  /** Store the intent before any request, or return the operation that the command stored. */
  readonly reserveOperation: (
    command: HostAuthority,
    digest: string,
    write: Effect.Effect<unknown, AccessDenied>,
  ) => StoreStep<
    /** The operation is stored under this command. */
    | Ticket
    /** The command stored other inputs earlier. */
    | HostConflict,
    HostDenied
  >;

  /** Check read access and the approval again, and commit that a request is about to be sent. */
  readonly markDispatched: (
    ticket: Ticket,
    command: HostAuthority,
    checks: HostChecks,
    idempotencyMs: HostAdapter["idempotencyMs"],
  ) => StoreStep<
    /** The caller holds the only ticket that may send. */
    | Ticket
    /** Another request could cause a second effect, so nothing changed. */
    | "unsafe",
    HostDenied
  >;

  /** Check read access and the approval again for a marked request, and leave it as it is. */
  readonly confirmDispatched: (
    ticket: Ticket,
    command: HostAuthority,
    checks: HostChecks,
  ) => StoreStep<boolean>;

  /**
   * Store the effect of an accepted answer next to an open request, and leave its version as it is.
   * A ticket that is no longer current and an operation that already keeps an effect change nothing.
   */
  readonly keepAccepted: (ticket: Ticket, effectId: string) => StoreStep<void>;

  /** Store the outcome of a request. */
  readonly settleOperation: (
    ticket: Ticket,
    outcome:
      /** One effect belongs to the operation. */
      | HostReceipt
      /** No earlier request had an effect, and none can have one later. */
      | "absent",
  ) => StoreStep<Ticket, HostDenied>;

  /**
   * Record a refusal that no other step records. The caller matters for "forbidden" only, and an
   * omitted one counts as nobody. Every other reason names the actor of the intent.
   */
  readonly auditHostDenial: (
    intent: HostIntent,
    reason: HostDenialReason,
    event: HostDenialEvent,
    caller?:
      /** A read check answered for this actor and project. */
      | ExpectedCaller
      /** No read check answered, so nobody is confirmed. */
      | null,
  ) => StoreStep<void>;
};

/** Supply everything that a host operation trusts. No field comes from a request. */
export type HostServices = {
  /** Supply the durable store of intents and outcomes. */
  readonly store: HostStore;

  /** Supply the adapter for the action, installation, host and account of the intent. */
  readonly adapter: HostAdapter;

  /** Ask the host whether a saved repository and account are still the same. */
  readonly confirm: (
    saved: RepositoryBinding,
  ) => Effect.Effect<RepositoryBinding, RepositoryRefusal>;

  /** Resolve the current facts for the approval. It runs in a transaction without a network. */
  readonly write: Effect.Effect<unknown, AccessDenied>;

  /**
   * Check whether the authenticated caller may read behind the alias of a repository now.
   * It runs without a network. Its result is compared with the original caller and repository.
   */
  readonly read: (saved: RepositoryBinding) => Effect.Effect<ReadAuthority, AccessDenied>;

  /**
   * Learn that the authority of a write could not be confirmed in time, so nothing was sent. It runs
   * if the sender needs `sendWithinMs` or longer after the start of its mark. It also runs if the
   * last check before the write fails in the store, or confirms the authority only after
   * `prepareWithinMs`. A check that denies the authority does not run it.
   */
  readonly noteUnconfirmed?: Effect.Effect<void>;
};

/** Receive what is known about a write after one call. */
export type HostOutcome =
  /** Exactly one reported effect is attributed to the operation. */
  | {
      /** Select a write whose effect is attributed to the operation. */
      readonly result: "observed";

      /** Identify the operation that caused the effect. */
      readonly operationId: string;

      /** Identify the effect at the host. */
      readonly receipt: HostReceipt;
    }
  /** The write has no attributed effect. */
  | {
      /** Say whether an effect can still exist or appear. */
      readonly result:
        /** No request had an effect, and none sent so far can have one later. */
        | "absent"
        /** An effect may exist or appear later. */
        | "uncertain";
    };

/** List every expected failure of a host operation. */
export type HostFailure =
  /** The command is refused, or another participant changed the operation first. */
  | HostDenied
  /** A repository could not be confirmed, so nothing was sent in this call. */
  | RepositoryRefusal
  /** The database fails. A request may have been sent if the outcome could not be stored. */
  | SqlError
  /** The store cannot be used here, so nothing was sent in this call. */
  | Blocked;

/** Name a refusal that is audited here and fails with the same reason. */
type AuditedRefusal = Exclude<
  HostDenialReason,
  /** A refused confirmation is returned with its own cause instead. */
  "repository"
>;

/** Receive what one answer of the host proves about an operation. */
type Proof =
  /** Exactly one effect belongs to the operation. */
  | HostReceipt
  /** No request had an effect, and none sent so far can have one later. */
  | "absent"
  /** The operation ID is on several effects, or on one that does not match the write. */
  | "contested"
  /** The answer proves nothing, so the outcome stays open. */
  | undefined;

/** Take the steps that the state of an operation permits, and return its last version. */
type Advance = (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) => Effect.Effect<Ticket, HostFailure, SqlClient.SqlClient>;

/** Hold both times of one moment, because neither clock alone shows every pause. */
type Moment = {
  /** Supply the wall time in milliseconds. It can be set back during a pause. */
  readonly wallMs: number;

  /** Supply the monotonic time in nanoseconds. It can stand still while the machine sleeps. */
  readonly monotonicNanos: bigint;
};

/** Take over the command, so that a later change by the caller has no effect on the call. */
const takeOver = Effect.fn(function* (command: HostCommand) {
  // Another shape is a defect, because a refusal would store its free text in the audit trail.
  const intent = yield* Effect.fromResult(decodeHostIntent(command.intent)).pipe(Effect.orDie);

  const own: HostCommand = {
    intent,
    // The terms hold no nested value, so a spread leaves nothing shared with the caller.
    scope: {
      ...command.scope,
    },
    grant: command.grant,
    // The constructor always copies, while `slice` of a Node buffer shares its memory.
    payload: new Uint8Array(command.payload),
  };

  return own;
});

/** Select the store alone, because a refusal only adds an entry to the audit trail. */
type AuditServices = Pick<
  HostServices,
  /** Supply the store that records the refusal. */
  "store"
>;

/** Audit a refusal, then fail with its reason. A failed audit entry fails the call instead. */
const refuse = Effect.fn(function* (
  intent: HostIntent,
  reason: AuditedRefusal,
  event: HostDenialEvent,
  { store }: AuditServices,
  caller?: ReadDenied["caller"],
) {
  yield* store.auditHostDenial(intent, reason, event, caller);

  return yield* new HostDenied({
    reason,
  });
});

/** Select the read check alone, because a preview has neither an adapter nor a stored operation. */
type ReadServices = Pick<
  HostServices,
  /** Check whether the authenticated caller may read a saved repository now. */
  "read"
>;

/** Check one repository now. Access of another caller or to another repository is denied. */
const checkRead = Effect.fn(function* (
  caller: ExpectedCaller,
  saved: RepositoryBinding,
  { read }: ReadServices,
) {
  const authority = yield* read(saved);

  // The check can succeed for whoever asks now, and an alias can lead elsewhere by now.
  if (!readsOriginal(caller, saved, authority)) {
    return yield* new AccessDenied({
      reason: "identity",
    });
  }

  return authority;
});

/**
 * Check that a caller, such as the one of a preview, may read each repository now. It runs without
 * a network and audits nothing. The first denial ends the check. An answer for another actor,
 * project or repository is a denial as well.
 * @param caller Actor and project that the answers must name.
 * @param repositories Saved repositories in the order of the checks.
 * @param services Read check of the authenticated caller.
 * @returns The confirmed access to each repository in the same order.
 */
export function checkReads(
  caller: ExpectedCaller,
  repositories: readonly RepositoryBinding[],
  services: ReadServices,
): Effect.Effect<readonly ReadAuthority[], AccessDenied> {
  /** Check one repository for this caller. */
  function check(saved: RepositoryBinding) {
    return checkRead(caller, saved, services);
  }

  return Effect.forEach(repositories, check);
}

/** Keep what the read check of one repository says. */
type ReadFinding = {
  /** Identify who asked, as far as the check answered. */
  readonly caller: ReadDenied["caller"];

  /** Say whether the answer names the expected caller and the saved repository. */
  readonly original: boolean;
};

/** Keep a denied check as a finding, because it says nothing about who asked. */
function findNobody() {
  const finding: ReadFinding = {
    caller: null,
    original: false,
  };

  return Effect.succeed(finding);
}

/** Ask for one repository, and judge the answer without ending the check. */
function findReader(
  expected: ExpectedCaller,
  saved: RepositoryBinding,
  { read }: ReadServices,
): Effect.Effect<ReadFinding> {
  /** Name the caller of the answer, whether or not it is the expected one. */
  function judge(authority: ReadAuthority): ReadFinding {
    return {
      caller: {
        actorId: authority.actorId,
        projectId: authority.projectId,
      },
      original: readsOriginal(expected, saved, authority),
    };
  }

  return read(saved).pipe(Effect.map(judge), Effect.catchTag("AccessDenied", findNobody));
}

/** Detect a finding that permits the read. */
function isOriginalReader({ original }: ReadFinding) {
  return original;
}

/** Detect a finding that names who asked. */
function namesCaller({ caller }: ReadFinding) {
  return caller !== null;
}

/**
 * Check that the caller of a write may read each repository now, and find out who asked.
 * Every repository is asked for once, also after a denial, because a later answer can still name
 * the caller. A refusal carries the caller of the first answer, or nobody without an answer.
 */
const confirmReads = Effect.fn(function* (
  expected: ExpectedCaller,
  repositories: readonly RepositoryBinding[],
  services: ReadServices,
) {
  /** Ask for one repository on behalf of this caller. */
  function find(saved: RepositoryBinding) {
    return findReader(expected, saved, services);
  }

  const findings = yield* Effect.forEach(repositories, find);

  if (!findings.every(isOriginalReader)) {
    yield* new ReadDenied({
      caller: findings.find(namesCaller)?.caller ?? null,
    });
  }
});

/** Select the read check and the store, because a refused read is audited. */
type AuditedReadServices = Pick<
  HostServices,
  /** Check whether the authenticated caller may read a saved repository now. */
  | "read"
  /** Supply the store that records the refusal. */
  | "store"
>;

/** Require read access to each repository now. A refusal is audited once as "forbidden". */
const requireRead = Effect.fn(function* (
  intent: HostIntent,
  repositories: readonly RepositoryBinding[],
  event: HostDenialEvent,
  services: AuditedReadServices,
) {
  /** Refuse each repository alike, so that the caller cannot tell which one is out of reach. */
  function refuseRead({ caller }: ReadDenied) {
    return refuse(intent, "forbidden", event, services, caller);
  }

  yield* confirmReads(intent, repositories, services).pipe(
    Effect.catchTag("ReadDenied", refuseRead),
  );
});

/**
 * Require that the caller of a write may still read its source and its destination.
 *
 * `runHostOperation` and `reconcileHostOperation` check this before they return an outcome or the
 * refusal of a repository. A caller that asks the host again after that, for example to describe the
 * outcome, needs this check directly before it stores or returns the answer, because access can end
 * while the host works.
 *
 * A denial is audited once for the event "result" and fails with "forbidden". The operation stays
 * as it is, so the same command gives its outcome after access returns.
 * @param intent Write whose actor, project and repositories the answers must name.
 * @param services Read check of the authenticated caller, and the store that audits a denial.
 */
export function requireResultReads(
  intent: HostIntent,
  services: AuditedReadServices,
): Effect.Effect<
  void,
  /** The caller may not read one of the repositories now. */
  | HostDenied
  /** The database fails, so the denial may not be audited. */
  | SqlError
  /** The store cannot be used here, so the denial is not audited. */
  | Blocked,
  SqlClient.SqlClient
> {
  return requireRead(intent, boundRepositories(intent), "result", services);
}

/** Compare the bytes to send with the digest that the intent names. */
function hasIntendedBytes({ intent, payload }: HostCommand) {
  return sha256(payload) === intent.payloadDigest;
}

/** Compare the installation and the registration of an adapter with the approved ones. */
function isApprovedInstallation(
  { installation, settings }: HostAdapter,
  { binding }: RepositoryBinding,
) {
  // Two installations can share a host and an account, so neither of those tells them apart.
  return installation === binding.adapter && settings === binding.settings;
}

/** Compare the action, the installation, the host and the account of an adapter with a write. */
function servesIntent(adapter: HostAdapter, { action, destination }: HostIntent) {
  return (
    adapter.action === action &&
    adapter.apiRoot === destination.apiRoot &&
    adapter.principalId === destination.principalId &&
    isApprovedInstallation(adapter, destination)
  );
}

/** Require the bytes, the adapter and the project of the intent. A difference is audited. */
const requireMatch = Effect.fn(function* (command: HostCommand, services: HostServices) {
  const { intent } = command;

  if (!hasIntendedBytes(command)) {
    yield* refuse(intent, "approval", "write", services);
  }

  // The confirmation covers the saved host and account only, not the ones an adapter would use.
  if (!servesIntent(services.adapter, intent)) {
    yield* refuse(intent, "approval", "write", services);
  }

  // A read check compares the caller's project only, not the one a repository was saved for.
  if (!savedInProject(intent.projectId, boundRepositories(intent))) {
    yield* refuse(intent, "approval", "write", services);
  }
});

/** Refuse a reused request ID, and name the conflict only to a reader of the stored write. */
const refuseConflict = Effect.fn(function* (
  intent: HostIntent,
  { conflict }: HostConflict,
  services: HostServices,
) {
  // The stored write can name other repositories, and a conflict reveals that it exists.
  yield* requireRead(intent, conflict, "write", services);

  return yield* refuse(intent, "conflict", "write", services);
});

/** Store the write or find its operation. Other inputs under the same request ID are refused. */
const reserve = Effect.fn(function* (command: HostCommand, services: HostServices) {
  const { intent } = command;

  const { store, write } = services;

  const reserved = yield* store.reserveOperation(command, hostInputDigest(intent), write);

  if ("conflict" in reserved) {
    return yield* refuseConflict(intent, reserved, services);
  }

  return reserved;
});

/**
 * Ask the host for both repositories. A refusal is audited and returned unchanged, but only to a
 * caller who may still read them. Any other caller is refused with "forbidden" for the given event.
 */
const confirmRepositories = Effect.fn(function* (
  intent: HostIntent,
  event: HostDenialEvent,
  services: HostServices,
) {
  const { store, confirm } = services;

  const repositories = boundRepositories(intent);

  /** Check the access, audit the refusal, then fail with the cause that the host lookup gave. */
  const returnRefusal = Effect.fn(function* (refusal: RepositoryRefusal) {
    // The cause shows what the host answered, so it needs the same access as an outcome. The check
    // comes before the audit entry, because one refused call leaves one entry.
    yield* requireRead(intent, repositories, event, services);

    yield* store.auditHostDenial(intent, "repository", "write");

    return yield* Effect.fail(refusal);
  });

  yield* Effect.forEach(repositories, confirm).pipe(Effect.catch(returnRefusal));
});

/** Keep a missing answer as a value of its own, so that nobody takes it for a proof. */
function missingAnswer() {
  return Effect.succeed("unanswered" as const);
}

/** Keep the decoded effect of a reply. An effect of another shape counts as no answer. */
function checkReply(reply: HostReply) {
  if (reply === "refused") {
    return reply;
  }

  const evidence = decodeHostEvidence(reply);

  return Result.isSuccess(evidence) ? evidence.success : "unanswered";
}

/** Keep the decoded effects of an observation. One effect of another shape spoils them all. */
function checkObservation(observation: HostObservation) {
  if (observation === "absent") {
    return observation;
  }

  // Without the spoiled effect the rest could look like a single match.
  const evidence = decodeHostEvidenceList(observation);

  return Result.isSuccess(evidence) ? evidence.success : "unanswered";
}

/** Read both clocks. */
const readMoment = Effect.fn(function* () {
  const moment: Moment = {
    wallMs: yield* Clock.currentTimeMillis,
    monotonicNanos: yield* Clock.monotonicTimeNanos,
  };

  return moment;
});

/** Measure the milliseconds between two moments by the clock that moved further. */
function elapsedMs(start: Moment, end: Moment) {
  const wallMs = end.wallMs - start.wallMs;

  const monotonicMs = Number(end.monotonicNanos - start.monotonicNanos) / 1_000_000;

  return Math.max(wallMs, monotonicMs);
}

/** Subtract the preparation limit from the lifetime of an ID, as a request can leave that late. */
function repeatableMs({ idempotencyMs }: HostAdapter) {
  return idempotencyMs === null ? null : idempotencyMs - prepareWithinMs;
}

/** Detect an operation with a request that may still have an effect. */
function hasOpenRequest({ state }: Ticket) {
  return state === "dispatched";
}

/** Read what a reply proves. The ticket is the version from before this request. */
function provenByReply(
  intent: HostIntent,
  before: Ticket,
  reply:
    /** The host answered the request. */
    | HostReply
    /** The reply is missing. */
    | "unanswered",
): Proof {
  if (reply === "unanswered") {
    return undefined;
  }

  if (reply === "refused") {
    // It covers this attempt only, and an earlier request may still have an effect.
    return hasOpenRequest(before) ? undefined : "absent";
  }

  return attribute(intent, before.operationId, [reply]);
}

/** Read what an observation proves about every request sent so far. */
function provenByObservation(
  intent: HostIntent,
  { operationId }: Ticket,
  observation: HostObservation,
): Proof {
  if (observation === "absent") {
    return "absent";
  }

  return attribute(intent, operationId, observation);
}

/** Store a proven outcome, and leave an open or contested one as it is. */
const settle = Effect.fn(function* (ticket: Ticket, proof: Proof, { store }: HostServices) {
  if (proof === undefined) {
    return ticket;
  }

  if (proof === "contested") {
    return ticket;
  }

  return yield* store.settleOperation(ticket, proof);
});

/** Bind the checks that the store repeats in the transaction of a mark. */
function checksFor(intent: HostIntent, services: HostServices): HostChecks {
  return {
    read: confirmReads(intent, boundRepositories(intent), services),
    write: services.write,
  };
}

/** Number an attempt by the version of its mark, since every later mark has a higher one. */
function attemptOf(intent: HostIntent, { operationId, fence }: Ticket): HostAttempt {
  return {
    intent,
    operationId,
    attempt: fence,
  };
}

/** Hold a request back that was not denied, and note that it could not be confirmed in time. */
function holdBack({ noteUnconfirmed = Effect.void }: HostServices) {
  return Effect.as(noteUnconfirmed, false);
}

/** Check the authority of a marked request again, and then the time since its mark started. */
const confirmInTime = Effect.fn(function* (
  started: Moment,
  marked: Ticket,
  command: HostCommand,
  checks: HostChecks,
  services: HostServices,
) {
  const confirmed = yield* services.store.confirmDispatched(marked, command, checks);

  // A denied check is complete, so it leaves no note even if it was slow.
  if (!confirmed) {
    return false;
  }

  // Read the clocks after the store, because the wait for the database counts as well.
  const now = yield* readMoment();

  if (elapsedMs(started, now) >= prepareWithinMs) {
    return yield* holdBack(services);
  }

  return true;
});

/** Build the last check before a write. It never fails and asks its adapter for no database. */
const buildLastCheck = Effect.fn(function* (
  started: Moment,
  marked: Ticket,
  command: HostCommand,
  checks: HostChecks,
  services: HostServices,
) {
  const sql = yield* SqlClient.SqlClient;

  const check = confirmInTime(started, marked, command, checks, services);

  /** Send nothing after a failure of the store, because nothing then proves the authority. */
  function holdUnproven() {
    return holdBack(services);
  }

  return check.pipe(Effect.catch(holdUnproven), Effect.provideService(SqlClient.SqlClient, sql));
});

/** Build the step that stores an accepted effect. It asks its adapter for no database. */
const buildKeepAccepted = Effect.fn(function* (marked: Ticket, { store }: HostServices) {
  const sql = yield* SqlClient.SqlClient;

  /** Go on after a failure of the store, because the call still settles from the answer it holds. */
  function goOn() {
    return Effect.void;
  }

  /** Store the effect for the marked version only. */
  function keepAccepted(effectId: string): Effect.Effect<void> {
    return store
      .keepAccepted(marked, effectId)
      .pipe(Effect.catch(goOn), Effect.provideService(SqlClient.SqlClient, sql));
  }

  return keepAccepted;
});

/** Send one marked request and check its reply. A sender that is too late sends nothing. */
const sendInTime = Effect.fn(function* (
  started: Moment,
  marked: Ticket,
  command: HostCommand,
  checks: HostChecks,
  services: HostServices,
) {
  const { intent, payload } = command;

  const mayStillSend = yield* buildLastCheck(started, marked, command, checks, services);

  const keepAccepted = yield* buildKeepAccepted(marked, services);

  const now = yield* readMoment();

  if (elapsedMs(started, now) >= sendWithinMs) {
    // Without the note the caller could not tell this end from a refusal of the host.
    yield* holdBack(services);

    // An unsent request has no effect, which is exactly what a refusal of the host says.
    return "refused" as const;
  }

  return yield* services.adapter
    .dispatch(attemptOf(intent, marked), payload, mayStillSend, keepAccepted)
    .pipe(Effect.map(checkReply), Effect.catchTag("HostUnknown", missingAnswer));
});

/** Select the step that an adapter takes before a request. Without one it is always ready. */
function preparationOf({ prepare = Effect.void }: HostAdapter) {
  return prepare;
}

/**
 * Prepare the adapter, confirm both repositories, send one request if the store permits it, and
 * store its proof.
 */
const sendOnce = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  const { intent } = command;

  const { store, adapter } = services;

  // Prepare first, because it can take long and neither the confirmation nor the mark may age.
  yield* preparationOf(adapter);

  // Confirm here, because the account can change during an observation, which has no time limit.
  // The clock is read afterwards, so a slow confirmation does not use up the send limit.
  yield* confirmRepositories(intent, "write", services);

  const checks = checksFor(intent, services);

  // Start before the mark, because the lifetime of the operation ID can start inside of it.
  const started = yield* readMoment();

  const marked = yield* store.markDispatched(ticket, command, checks, repeatableMs(adapter));

  if (marked === "unsafe") {
    return ticket;
  }

  // The mark is committed first, so a stopped process never leaves an unrecorded request behind.
  const reply = yield* sendInTime(started, marked, command, checks, services);

  const proof = provenByReply(intent, ticket, reply);

  return yield* settle(marked, proof, services);
});

/** Send a write that was never sent, and leave an operation in any other state as it is. */
const sendRecorded = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  if (ticket.state !== "recorded") {
    return ticket;
  }

  return yield* sendOnce(ticket, command, services);
});

/** Observe every attempt up to the version of a ticket, and check the answer of the host. */
function observeAttempts(intent: HostIntent, ticket: Ticket, { adapter }: HostServices) {
  return adapter
    .observe(attemptOf(intent, ticket))
    .pipe(Effect.map(checkObservation), Effect.catchTag("HostUnknown", missingAnswer));
}

/** Confirm both repositories and observe an open request. A repeat needs an uncontested answer. */
const recoverOpen = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  const { intent } = command;

  // The write left earlier, so a caller without access is denied its outcome only.
  yield* confirmRepositories(intent, "result", services);

  const observation = yield* observeAttempts(intent, ticket, services);

  // An unanswered observation could hide an effect, so it never leads to another request.
  if (observation === "unanswered") {
    return ticket;
  }

  const proof = provenByObservation(intent, ticket, observation);

  // A repeat could add an effect, and its reply shows only one, which would hide the dispute.
  if (proof === "contested") {
    return ticket;
  }

  // An observation without proof keeps the version, so a reply on its way can still settle it.
  const settled = yield* settle(ticket, proof, services);

  if (settled.state === "observed") {
    return settled;
  }

  return yield* sendOnce(settled, command, services);
});

/** Recover an open request, send a write without one, and leave an observed write as it is. */
const settleOrSend = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  if (ticket.state === "observed") {
    return ticket;
  }

  if (hasOpenRequest(ticket)) {
    return yield* recoverOpen(ticket, command, services);
  }

  return yield* sendOnce(ticket, command, services);
});

/** Describe the last version of an operation for the caller. */
function outcomeOf({ operationId, state, receipt }: Ticket): HostOutcome {
  if (receipt !== null) {
    return {
      result: "observed",
      operationId,
      receipt,
    };
  }

  return {
    result: state === "absent" ? "absent" : "uncertain",
  };
}

/**
 * Check the access again before a lost place in the operation is reported, because "stale" says that
 * somebody else changed the stored write. Every other denial returns at once.
 */
const returnDenial = Effect.fn(function* (
  intent: HostIntent,
  denied: HostDenied,
  services: AuditedReadServices,
) {
  if (denied.reason === "stale") {
    yield* requireResultReads(intent, services);
  }

  return yield* Effect.fail(denied);
});

/** Check a command, advance its operation, and check access again before the outcome returns. */
const perform = Effect.fn(function* (
  received: HostCommand,
  services: HostServices,
  advance: Advance,
) {
  const command = yield* takeOver(received);

  const { intent } = command;

  // Every later answer depends on stored operations, so access comes before the lookup.
  yield* requireRead(intent, boundRepositories(intent), "write", services);

  yield* requireMatch(command, services);

  const reserved = yield* reserve(command, services);

  /** Withhold a lost place from a caller without access. */
  function explain(denied: HostDenied) {
    return returnDenial(intent, denied, services);
  }

  const latest = yield* advance(reserved, command, services).pipe(
    Effect.catchTag("HostDenied", explain),
  );

  // The caller can lose access while the host or the store works.
  yield* requireResultReads(intent, services);

  return outcomeOf(latest);
});

/**
 * Perform one approved write, or return what is known about it.
 *
 * It sends at most one request, and only while the operation is "recorded". In every other state
 * it sends nothing: "dispatched" gives "uncertain", "absent" gives "absent", and "observed" gives
 * the stored receipt.
 *
 * An adapter with a `prepare` step runs it once before a request, outside of both time limits. Both
 * repositories are confirmed after it, right before the request. A sender that needs `sendWithinMs`
 * or longer from the start of its mark sends nothing. An adapter that asks the host anything first
 * checks the authority again before its write, which must leave within `prepareWithinMs`. If one of
 * these limits ends the attempt, or the store fails in that last check, `noteUnconfirmed` runs and
 * nothing is sent. A reservation or a mark that fails ends the call without this note.
 *
 * Read access to the source and the destination is checked before the lookup, in the transaction
 * that commits the mark, and before any outcome is returned. Each check must answer for the actor
 * and the project of the intent, and for the saved repositories. Both repositories are always
 * asked for, so that the audit entry of a refusal can name the caller whom an answer confirmed.
 *
 * A `RepositoryRefusal` counts as such an outcome, and so does the denial "stale" of an operation
 * that somebody else changed. A caller who lost access by then receives "forbidden" instead of
 * either one, and any other caller receives it unchanged.
 *
 * Other bytes than the intent names are refused with "approval" before the lookup. So is an
 * adapter for another action, installation, registration, host or account, and so is a source or a
 * destination that was saved for another project.
 *
 * An intent of another shape is a defect, and nothing is stored or audited for it.
 */
export function runHostOperation(
  command: HostCommand,
  services: HostServices,
): Effect.Effect<HostOutcome, HostFailure, SqlClient.SqlClient> {
  return perform(command, services, sendRecorded);
}

/**
 * Settle a write whose outcome is open, and send again only if a second effect is impossible.
 *
 * It may send in the states "recorded" and "absent". In the state "dispatched" it observes the host
 * first. It then sends only if the host proves absence or still recognizes the operation ID, and
 * otherwise returns "uncertain". In the state "observed" it never sends and returns the receipt.
 *
 * An observation with several effects under the operation ID, or with one that does not match the
 * write, gives "uncertain" and sends nothing. Both repositories are confirmed right before each
 * request, and also before an observation.
 *
 * Each request needs the same current authority as the first one, for the original destination.
 * Read access, the bytes, the adapter, the saved project, both time limits and the shape of the
 * intent are checked as in `runHostOperation`, so read access is also checked in the transaction
 * that commits each mark, and before a `RepositoryRefusal` or the denial "stale" returns.
 */
export function reconcileHostOperation(
  command: HostCommand,
  services: HostServices,
): Effect.Effect<HostOutcome, HostFailure, SqlClient.SqlClient> {
  return perform(command, services, settleOrSend);
}
