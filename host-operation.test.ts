import { inspect } from "node:util";
import { Clock, Deferred, Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, it } from "vitest";
import {
  decodeHostIntent,
  HostDenied,
  HostUnknown,
  type HostEvidence,
  type HostIntent,
  type HostReceipt,
  type HostState,
} from "./core/host-operation.ts";
import type { RepositoryBinding } from "./core/repository.ts";
import { sha256 } from "./digest.ts";
import { storeAfterMark } from "./last-check-fixture.ts";
import {
  controlledHost,
  keepNothing,
  type ControlledHostOptions,
  type LedgerEffect,
  type RequestGate,
} from "./orchestration/host-operation-fixture.ts";
import {
  prepareWithinMs,
  reconcileHostOperation,
  runHostOperation,
  sendWithinMs,
  type HostAdapter,
  type HostAttempt,
  type HostCommand,
  type HostFailure,
  type HostObservation,
  type HostOutcome,
  type HostReply,
  type HostServices,
  type KeepAccepted,
} from "./orchestration/host-operation.ts";
import { AccessDenied } from "./policies/access.ts";
import { decodeApproval, type Approval } from "./policies/approval.ts";
import { hostInputDigest, type ReadAuthority } from "./policies/host-write.ts";
import { authorizeScope, RepositoryDenied } from "./policies/repository-access.ts";
import { RepositoryFailure } from "./runtime/repository-host.ts";
import { migrate } from "./state/migrations.ts";
import { decideApproval } from "./state/postgres-approvals.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { hostOperationStore } from "./state/postgres-host-operations.ts";

/** Identify the project of every write. */
const projectId = "PROJECT-a";

/** Identify the actor who owns every write. */
const owner = "ACTOR-owner";

/** Span one minute in milliseconds. */
const minute = 60_000;

const destination = {
  version: 1,
  binding: {
    stage: "STAGE-publish",
    contract: {
      id: "repository-host",
      version: "1",
    },
    adapter: "forge",
    origin: {
      _tag: "stage",
      from: ["default.jsonc"],
    },
    required: [],
    optional: [],
    gaps: [],
    settings: "c".repeat(64),
  },
  projectId,
  action: "repository.read",
  alias: "widgets",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: "18.6.0",
  repositoryId: "900001",
  principalId: "900002",
};

const source = {
  ...destination,
  alias: "gadgets",
  repositoryId: "900003",
};

/** Describe one kind of remote write of the tests. */
type RemoteWrite = {
  /** Name the action. */
  readonly action: string;

  /** Name the object in the destination. */
  readonly locator: string;

  /** Supply the revision that the object must still have. */
  readonly expected:
    /** The object has this revision. */
    | string
    /** The action has no condition. */
    | null;

  /** Supply the text of the payload. */
  readonly content: string;

  /** Name the repository that the write comes from. An absent key selects gadgets. */
  readonly source?: typeof destination;

  /** Name the repository that the write changes. An absent key selects widgets. */
  readonly destination?: typeof destination;
};

const refWrite: RemoteWrite = {
  action: "ref.update",
  locator: "refs/heads/main",
  expected: "rev-old",
  content: "rev-payload-marker",
};

const commentWrite: RemoteWrite = {
  action: "comment.create",
  locator: "changes/7/comments",
  expected: null,
  content: "private-comment-marker",
};

/** Name the role of the actor's only grant. */
type Role =
  /** The role may write to the repository. */
  | "implementer"
  /** The role may only read. */
  | "reviewer";

/** Hold the trusted facts that a test changes between and during calls. */
type World = {
  /** Identify the actor of the current session. */
  actorId: string;

  /** Identify the project of the current session. */
  projectId: string;

  /** List the actors who may read. */
  readonly readers: Set<string>;

  /** List the aliases that a reader may read. */
  readonly readable: Set<string>;

  /** Map each alias to the repository that it leads to now. */
  readonly leads: Map<string, ReadAuthority["repository"]>;

  /** Name the owner's role for writes. */
  role: Role;

  /** Name the policy that governs writes now. */
  policy: string;

  /** Supply the host's time in milliseconds. */
  now: number;
};

/** Choose what the controlled host guarantees. */
type Guarantees = Omit<ControlledHostOptions, "account" | "now">;

/** Pair the trusted facts with the controlled host of one test. */
type Scene = {
  /** Supply the facts. */
  readonly world: World;

  /** Supply the host and its ledger. */
  readonly host: ReturnType<typeof controlledHost>;
};

/** Receive the end of one call as a comparable value. */
type Answer =
  /** The call returns an outcome. */
  | HostOutcome
  /** The call is denied. */
  | {
      /** Name the reason of the denial. */
      readonly refused: HostDenied["reason"];
    }
  /** The call fails for another expected reason. */
  | {
      /** Supply the failure as the caller receives it. */
      readonly failed: Exclude<HostFailure, HostDenied>;
    };

const uncertain: Answer = {
  result: "uncertain",
};

const absent: Answer = {
  result: "absent",
};

/** Describe a denied call. */
function refusedAs(reason: HostDenied["reason"]): Answer {
  return {
    refused: reason,
  };
}

/** Turn the result of a call into an answer. */
function answerOf(result: Result.Result<HostOutcome, HostFailure>): Answer {
  if (Result.isSuccess(result)) {
    return result.success;
  }

  if (result.failure instanceof HostDenied) {
    return refusedAs(result.failure.reason);
  }

  return {
    failed: result.failure,
  };
}

/** Keep expected failures as values, while a defect still rejects. */
function answered(call: Effect.Effect<HostOutcome, HostFailure, SqlClient.SqlClient>) {
  return Effect.map(Effect.result(call), answerOf);
}

/** Encode the text of a payload. */
function bytesOf(content: string) {
  return new TextEncoder().encode(content);
}

/** Decode the write of one request key. */
function intentFor(key: string, write: RemoteWrite): HostIntent {
  return Result.getOrThrow(
    decodeHostIntent({
      projectId,
      actorId: owner,
      requestId: `REQUEST-${key}`,
      runId: "RUN-a",
      action: write.action,
      source: write.source ?? source,
      sourceRevision: "rev-source",
      destination: write.destination ?? destination,
      locator: write.locator,
      expected: write.expected,
      candidate: "rev-new",
      payloadDigest: sha256(bytesOf(write.content)),
    }),
  );
}

/** Decode terms that cover the write, with some terms replaced. */
function scopeFor(key: string, intent: HostIntent, terms: object) {
  const command = Effect.runSync(
    decodeApproval({
      event: "request",
      scope: {
        projectId,
        requestId: intent.requestId,
        approvalId: `APPROVAL-${key}`,
        actorId: owner,
        approverId: "ACTOR-lead",
        action: "repository.write",
        stageId: "STAGE-publish",
        environment: "preview",
        target: intent.destination.alias,
        candidate: intent.candidate,
        policy: "policy-1",
        inputDigest: hostInputDigest(intent),
        expiresAt: Date.UTC(2099, 0, 1),
        ...terms,
      },
    }),
  );

  return command.scope;
}

/** Resolve approval facts that match the terms. */
function factsFor(
  scope: Approval["scope"],
  callerRole:
    /** The actor of the approval asks. */
    | "operator"
    /** The assigned approver answers. */
    | "approver",
  role: Role = "implementer",
  live: Approval["scope"] = scope,
) {
  const context = {
    actorId: scope.actorId,
    projectId: scope.projectId,
    stageId: scope.stageId,
    environment: scope.environment,
  };

  return {
    caller: {
      actorId: callerRole === "operator" ? scope.actorId : scope.approverId,
      projectId: scope.projectId,
      role: callerRole,
    },
    live,
    access: {
      ...context,
      action: scope.action,
      resource: {
        projectId: scope.projectId,
        target: scope.target,
      },
      lineage: [
        {
          ...context,
          target: scope.target,
          role,
        },
      ],
      tools: [scope.action],
    },
  };
}

/** Detect a session whose actor may read the alias. */
function mayRead({ actorId, readers, readable }: World, alias: string) {
  return readers.has(actorId) && readable.has(alias);
}

/** Resolve the session's read grant for one alias, or deny it once the test removes it. */
function readFacts(world: World, alias: string): Effect.Effect<unknown, AccessDenied> {
  if (!mayRead(world, alias)) {
    return Effect.fail(
      new AccessDenied({
        reason: "grant",
      }),
    );
  }

  const context = {
    actorId: world.actorId,
    projectId: world.projectId,
    stageId: "STAGE-publish",
    environment: "preview",
  };

  return Effect.succeed({
    ...context,
    action: "repository.read",
    resource: {
      projectId: world.projectId,
      target: alias,
    },
    lineage: [
      {
        ...context,
        target: alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  });
}

/** Read where an alias leads now. */
function leadOf({ leads }: World, alias: string) {
  const repository = leads.get(alias);

  if (!repository) {
    throw Error("The alias leads nowhere");
  }

  return repository;
}

/** Pair an alias with the repository that it leads to. */
function leadTo(alias: string, repositoryId: string): [string, ReadAuthority["repository"]] {
  return [
    alias,
    {
      apiRoot: destination.apiRoot,
      repositoryId,
    },
  ];
}

/** Build the read check of the current session. */
function readAccess(world: World): HostServices["read"] {
  /** Authorize the session's actor against the facts of this moment. */
  function read({ alias }: RepositoryBinding) {
    const scope = {
      actorId: world.actorId,
      projectId: world.projectId,
      alias,
    };

    /** Resolve the facts when the check runs. */
    function resolve() {
      return readFacts(world, alias);
    }

    /** Report the authorized actor and the repository behind the alias. */
    function report(): ReadAuthority {
      return {
        actorId: scope.actorId,
        projectId: scope.projectId,
        repository: leadOf(world, alias),
      };
    }

    return Effect.map(authorizeScope(scope, Effect.suspend(resolve)), report);
  }

  return read;
}

/** Record each alias before the session's read check runs. */
function recordingAccess(world: World, asked: string[]): HostServices["read"] {
  const read = readAccess(world);

  /** Remember the alias, then check it. */
  function recordAndRead(saved: RepositoryBinding) {
    asked.push(saved.alias);

    return read(saved);
  }

  return recordAndRead;
}

/** Resolve the facts for the approval at the moment of each check. */
function writeAccess(world: World, scope: Approval["scope"]) {
  /** Apply the current role and policy of the test. */
  function resolve() {
    const live = {
      ...scope,
      policy: world.policy,
    };

    return factsFor(scope, "operator", world.role, live);
  }

  return Effect.sync(resolve);
}

/** Confirm a saved binding unchanged. */
function confirmSaved(saved: RepositoryBinding) {
  return Effect.succeed(saved);
}

/** Act while the repositories are confirmed, which is after the reservation. */
function confirmingAfter(act: () => void): HostServices["confirm"] {
  /** Act, then confirm the saved binding. */
  function confirm(saved: RepositoryBinding) {
    /** Run the action of the test. */
    function actNow() {
      act();

      return saved;
    }

    return Effect.sync(actNow);
  }

  return confirm;
}

/** Select a failure that a confirmation raises by itself. */
type OwnFailure = {
  /** Name the failure in the case title. */
  readonly name: string;

  /** Supply the failure. */
  readonly failure: RepositoryFailure | AccessDenied;
};

/** A host that does not answer and a denied grant fail alike for a lost access. */
const ownFailures: readonly OwnFailure[] = [
  {
    name: "RepositoryFailure",
    failure: new RepositoryFailure({
      instance: "forge",
      reason: "Unavailable",
    }),
  },
  {
    name: "AccessDenied",
    failure: new AccessDenied({
      reason: "grant",
    }),
  },
];

/** Change nothing while the repositories are confirmed. */
function noAction() {}

/** Act while the repositories are confirmed, then fail the confirmation. */
function failingAfter(act: () => void, failure: OwnFailure["failure"]): HostServices["confirm"] {
  /** Act, then report the failure of the case. */
  function confirm() {
    return Effect.andThen(Effect.sync(act), Effect.fail(failure));
  }

  return confirm;
}

/** Refuse to confirm one repository and confirm every other one. */
function refusingAlias(alias: string, refusal: RepositoryDenied): HostServices["confirm"] {
  /** Compare the alias of the saved binding. */
  function confirm(saved: RepositoryBinding) {
    return saved.alias === alias ? Effect.fail(refusal) : Effect.succeed(saved);
  }

  return confirm;
}

/** Change what the adapter reports in its reply. The change may add undeclared fields. */
function replyingWith(adapter: HostAdapter, change: object): HostAdapter {
  /** Send through the real adapter and alter the evidence. */
  function dispatch(
    attempt: HostAttempt,
    payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
    keepAccepted: KeepAccepted,
  ) {
    /** Keep a refusal and alter any effect. */
    function alter(reply: HostReply) {
      if (reply === "refused") {
        return reply;
      }

      return {
        ...reply,
        ...change,
      };
    }

    return Effect.map(adapter.dispatch(attempt, payload, mayStillSend, keepAccepted), alter);
  }

  return {
    ...adapter,
    dispatch,
  };
}

/** Run a step after the reply arrived and before the caller receives it. */
function actingAfterReply(adapter: HostAdapter, after: Effect.Effect<void>): HostAdapter {
  /** Send through the real adapter, then run the step. */
  function dispatch(
    attempt: HostAttempt,
    payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
    keepAccepted: KeepAccepted,
  ) {
    return Effect.tap(adapter.dispatch(attempt, payload, mayStillSend, keepAccepted), after);
  }

  return {
    ...adapter,
    dispatch,
  };
}

/** Run a step, then ask whether the request may still leave, as a preparing adapter does. */
function askingBefore(adapter: HostAdapter, before: Effect.Effect<void>): HostAdapter {
  /** Prepare, ask, and send only with permission. */
  function dispatch(
    attempt: HostAttempt,
    payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
    keepAccepted: KeepAccepted,
  ) {
    /** Refuse without the real adapter, or send through it. */
    function sendOrRefuse(allowed: boolean): ReturnType<HostAdapter["dispatch"]> {
      if (!allowed) {
        return Effect.succeed("refused");
      }

      return adapter.dispatch(attempt, payload, mayStillSend, keepAccepted);
    }

    const asked = Effect.andThen(before, mayStillSend);

    return Effect.flatMap(asked, sendOrRefuse);
  }

  return {
    ...adapter,
    dispatch,
  };
}

/** Give an adapter a step that it takes before a new write. */
function preparingWith(adapter: HostAdapter, prepare: Effect.Effect<void>): HostAdapter {
  return {
    ...adapter,
    prepare,
  };
}

/** Note each preparation in a log. */
function preparationIn(log: string[]): Effect.Effect<void> {
  /** Add the preparation to the log. */
  function note() {
    log.push("prepare");
  }

  return Effect.sync(note);
}

/** Change each effect that an observation lists. */
function observingWith(adapter: HostAdapter, change: object): HostAdapter {
  /** Keep a proven absence and alter any listed effect. */
  function alter(observation: HostObservation) {
    if (observation === "absent") {
      return observation;
    }

    /** Apply the change to one effect. */
    function altered(effect: HostEvidence) {
      return {
        ...effect,
        ...change,
      };
    }

    return observation.map(altered);
  }

  /** Observe through the real adapter and alter the answer. */
  function observe(latest: HostAttempt) {
    return Effect.map(adapter.observe(latest), alter);
  }

  return {
    ...adapter,
    observe,
  };
}

/** Run a step after the observation and before the caller receives it. */
function observingThen(adapter: HostAdapter, after: Effect.Effect<void>): HostAdapter {
  /** Observe through the real adapter, then run the step. */
  function observe(latest: HostAttempt) {
    return Effect.tap(adapter.observe(latest), after);
  }

  return {
    ...adapter,
    observe,
  };
}

/** List a second effect with another effect ID beside each observed effect. */
function observingTwice(adapter: HostAdapter): HostAdapter {
  /** Keep a proven absence and double any listed effect. */
  function double(observation: HostObservation) {
    if (observation === "absent") {
      return observation;
    }

    /** Give the same effect another identifier. */
    function second(effect: HostEvidence) {
      return {
        ...effect,
        effectId: `${effect.effectId}-second`,
      };
    }

    return [...observation, ...observation.map(second)];
  }

  /** Observe through the real adapter and double the answer. */
  function observe(latest: HostAttempt) {
    return Effect.map(adapter.observe(latest), double);
  }

  return {
    ...adapter,
    observe,
  };
}

/** Observe each effect with another content than the approved one. */
function observingOtherContent(adapter: HostAdapter): HostAdapter {
  return observingWith(adapter, {
    payloadDigest: "0".repeat(64),
  });
}

/** Observe each effect as caused by another account. */
function observingOtherAccount(adapter: HostAdapter): HostAdapter {
  return observingWith(adapter, {
    principalId: "900999",
  });
}

/** Note each request and each observation in a log, before the adapter acts. */
function recordingCalls(adapter: HostAdapter, log: string[]): HostAdapter {
  /** Note the request, then send it. */
  function dispatch(
    attempt: HostAttempt,
    payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
    keepAccepted: KeepAccepted,
  ) {
    /** Add the request to the log. */
    function note() {
      log.push("request");
    }

    const sending = adapter.dispatch(attempt, payload, mayStillSend, keepAccepted);

    return Effect.andThen(Effect.sync(note), sending);
  }

  /** Note the observation, then run it. */
  function observe(latest: HostAttempt) {
    /** Add the observation to the log. */
    function note() {
      log.push("observation");
    }

    return Effect.andThen(Effect.sync(note), adapter.observe(latest));
  }

  return {
    ...adapter,
    dispatch,
    observe,
  };
}

/** Note each alias whose saved binding is confirmed. */
function recordingConfirmations(log: string[]): HostServices["confirm"] {
  /** Add the alias to the log, then confirm the saved binding. */
  function confirm(saved: RepositoryBinding) {
    log.push(saved.alias);

    return confirmSaved(saved);
  }

  return confirm;
}

/** Refuse to confirm each alias that the test lists at the time of the confirmation. */
function refusingListed(
  refused: ReadonlySet<string>,
  refusal: RepositoryDenied,
): HostServices["confirm"] {
  /** Look up the alias in the current list. */
  function confirm(saved: RepositoryBinding) {
    return refused.has(saved.alias) ? Effect.fail(refusal) : Effect.succeed(saved);
  }

  return confirm;
}

/** Leave every observation without an answer. */
function unobservable(adapter: HostAdapter): HostAdapter {
  /** Report the missing answer. */
  function observe() {
    return Effect.fail(new HostUnknown());
  }

  return {
    ...adapter,
    observe,
  };
}

/** Select the adapter of the host for one action. */
function adapterOf(host: Scene["host"], action: string) {
  return action === refWrite.action ? host.refs : host.comments;
}

/** Create the facts and a host whose ref has its expected value. */
function sceneWith(guarantees: Guarantees = {}): Scene {
  const world: World = {
    actorId: owner,
    projectId,
    readers: new Set([owner]),
    readable: new Set(["gadgets", "widgets", "sprockets"]),
    leads: new Map([
      leadTo("gadgets", "900003"),
      leadTo("widgets", "900001"),
      leadTo("sprockets", "900004"),
    ]),
    role: "implementer",
    policy: "policy-1",
    now: 1_000_000,
  };

  /** Read the host time that the test controls. */
  function now() {
    return world.now;
  }

  const host = controlledHost({
    ...guarantees,
    account: {
      apiRoot: destination.apiRoot,
      principalId: destination.principalId,
      installation: destination.binding.adapter,
      settings: destination.binding.settings,
    },
    now,
  });

  host.moveRef(intentFor("seed", refWrite), "rev-old");

  return {
    world,
    host,
  };
}

/** Supply the real store and the controlled host, with some services replaced. */
function servicesFor(
  { world, host }: Scene,
  { intent, scope }: HostCommand,
  changes: Partial<HostServices> = {},
): HostServices {
  return {
    store: hostOperationStore,
    adapter: adapterOf(host, intent.action),
    confirm: confirmSaved,
    write: writeAccess(world, scope),
    read: readAccess(world),
    ...changes,
  };
}

/** Count what left for the host and what the host did. */
function trafficOf({ host }: Scene) {
  return {
    requests: host.requests().length,
    effects: host.effects().length,
  };
}

/** Describe a number of requests and effects. */
function traffic(requests: number, effects: number) {
  return {
    requests,
    effects,
  };
}

/** Describe the requests of one command, which all carry its grant, by their attempts. */
function requestsOf({ intent, grant }: HostCommand, attempts: readonly number[]) {
  /** Describe the request of one attempt. */
  function request(attempt: number) {
    return {
      action: intent.action,
      operationId: grant,
      attempt,
    };
  }

  return attempts.map(request);
}

/** List the content digests of the effects that the command caused. */
function digestsOf(scene: Scene, command: HostCommand) {
  /** Select the content digest of one effect. */
  function digestOf({ evidence }: LedgerEffect) {
    return evidence.payloadDigest;
  }

  return effectsOf(scene, command).map(digestOf);
}

/** Describe the audit entry of a call that the read checks refuse. */
function forbiddenEntry(
  event:
    /** The call is refused before its work. */
    | "write"
    /** Only the outcome is withheld. */
    | "result",
  actorId: string,
) {
  return {
    actor_id: actorId,
    event,
    result: "denied",
    reason: "forbidden",
  };
}

/** Select the read access that a caller loses. */
type LostRead = {
  /** Name the lost access in the case title. */
  readonly name: string;

  /** List the aliases that the caller can no longer read. */
  readonly aliases: readonly string[];

  /** Name the actor whom the audit entry then shows. */
  readonly actor: string;
};

/** One remaining alias still confirms who asks, and no remaining alias confirms nobody. */
const lostReads: readonly LostRead[] = [
  {
    name: "gadgets",
    aliases: ["gadgets"],
    actor: owner,
  },
  {
    name: "widgets",
    aliases: ["widgets"],
    actor: owner,
  },
  {
    name: "both aliases",
    aliases: ["gadgets", "widgets"],
    actor: "unresolved",
  },
];

/** Take the read access to each alias from the readers. */
function loseReads({ readable }: World, aliases: readonly string[]) {
  for (const alias of aliases) {
    readable.delete(alias);
  }
}

/** Give the read access to each alias back. */
function restoreReads({ readable }: World, aliases: readonly string[]) {
  for (const alias of aliases) {
    readable.add(alias);
  }
}

/** Describe the audit entry of a write that its approval or its adapter does not cover. */
const uncoveredEntry = {
  actor_id: owner,
  event: "write",
  result: "denied",
  reason: "approval",
};

/** Describe the audit entry of a repository that could not be confirmed. */
const unconfirmedEntry = {
  actor_id: owner,
  event: "write",
  result: "denied",
  reason: "repository",
};

/** List the ledger effects that the command caused. */
function effectsOf({ host }: Scene, { grant }: HostCommand) {
  /** Match the operation behind the effect. */
  function isOwn(effect: LedgerEffect) {
    return effect.operationId === grant;
  }

  return host.effects().filter(isOwn);
}

/** Read the receipt of the first own effect in the ledger. */
function ownReceipt(scene: Scene, command: HostCommand): HostReceipt {
  const [effect] = effectsOf(scene, command);

  if (!effect) {
    throw Error("The ledger has no effect of this command");
  }

  return {
    effectId: effect.evidence.effectId,
    revision: effect.evidence.revision,
  };
}

/** Describe the outcome that attributes the own effect. */
function observedBy(scene: Scene, command: HostCommand): Answer {
  return {
    result: "observed",
    operationId: command.grant,
    receipt: ownReceipt(scene, command),
  };
}

/** Describe the stored row of one command. */
function rowOf(
  { grant }: HostCommand,
  state: HostState,
  receipt:
    /** The effect is attributed. */
    | HostReceipt
    /** No receipt is stored. */
    | null = null,
) {
  return {
    operation_id: grant,
    state,
    receipt,
  };
}

/** Describe the stored row of an attributed command. */
function observedRow(scene: Scene, command: HostCommand) {
  return rowOf(command, "observed", ownReceipt(scene, command));
}

/** Fail a held scenario whose call ends before it reaches the gate. */
function rejectEarlyAnswer(): never {
  throw Error("The call ended before it reached the gate");
}

/** Wait until the call stands at the gate. */
async function heldAtHost(gate: RequestGate, call: Promise<Answer>) {
  await Promise.race([Effect.runPromise(gate.arrived), call.then(rejectEarlyAnswer)]);
}

/** Stop one call at a chosen step until the test lets it go on. */
type Pause = RequestGate & {
  /** Report that the call stands here, then wait for the test. */
  readonly wait: Effect.Effect<void>;
};

/** Build a gate for a step of the sender. */
function* buildPause() {
  const arrived = yield* Deferred.make<void>();

  const opened = yield* Deferred.make<void>();

  const pause: Pause = {
    wait: Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(opened)),
    arrived: Deferred.await(arrived),
    open: Effect.asVoid(Deferred.succeed(opened, undefined)),
  };

  return pause;
}

/** Hold a clock that stands still until the test moves it. */
type FrozenClock = {
  /** Provide this clock to one call. */
  readonly clock: Clock.Clock;

  /** Move the wall time and the monotonic time forward, each by its own milliseconds. */
  readonly move: (wallMs: number, monotonicMs: number) => void;
};

/** Freeze both times of the current clock. */
function* buildFrozenClock() {
  const current = yield* Clock.Clock;

  const startMillis = current.currentTimeMillisUnsafe();

  const startNanos = current.monotonicTimeNanosUnsafe();

  const moved = {
    wall: 0,
    monotonic: 0,
  };

  /** Read the frozen wall time in milliseconds. */
  function wallMillis() {
    return startMillis + moved.wall;
  }

  /** Read the frozen wall time in nanoseconds. */
  function wallNanos() {
    return BigInt(wallMillis()) * 1_000_000n;
  }

  /** Read the frozen monotonic time. */
  function monotonicNanos() {
    return startNanos + BigInt(moved.monotonic) * 1_000_000n;
  }

  // A clock can hold these readings as stored effects, which need their own replacement.
  const readings = {
    currentTimeMillis: Effect.sync(wallMillis),
    currentTimeNanos: Effect.sync(wallNanos),
    monotonicTimeNanos: Effect.sync(monotonicNanos),
  };

  const clock: Clock.Clock = {
    ...current,
    ...readings,
    currentTimeMillisUnsafe: wallMillis,
    currentTimeNanosUnsafe: wallNanos,
    monotonicTimeNanosUnsafe: monotonicNanos,

    /** Keep the sleeps of the current clock, which a spread alone can lose. */
    sleep(duration) {
      return current.sleep(duration);
    },
  };

  const frozen: FrozenClock = {
    clock,

    /** Advance the frozen times. */
    move(wallMs, monotonicMs) {
      moved.wall += wallMs;
      moved.monotonic += monotonicMs;
    },
  };

  return frozen;
}

/** The observed value equals the expected one. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The store fails the call. */
function expectStoreFailure(observed: Answer) {
  expect(observed).toEqual({
    failed: expect.objectContaining({
      _tag: "SqlError",
    }),
  });
}

/** One caller receives the receipt, and each other one a safe answer. */
function expectOneWinner(observed: readonly Answer[], receipt: Answer) {
  expect(observed).toContainEqual(receipt);

  for (const answer of observed) {
    expect([receipt, uncertain, refusedAs("stale")]).toContainEqual(answer);
  }
}

/** The stored rows hold the grant and none of the contents, as text or as bytes. */
function expectOmitted(observed: readonly string[], grant: string, contents: readonly string[]) {
  const text = observed.join("\n");

  expect(text).toContain(grant);

  for (const content of contents) {
    expect(text).not.toContain(content);
    expect(text).not.toContain(Buffer.from(content).toString("hex"));
  }
}

/** No audit row holds any of the markers. */
function expectUnrecorded(observed: unknown, markers: readonly string[]) {
  const text = JSON.stringify(observed);

  for (const marker of markers) {
    expect(text).not.toContain(marker);
  }
}

/** No printed rejection holds the marker. */
function expectUnprinted(observed: readonly string[], marker: string) {
  for (const printed of observed) {
    expect(printed).not.toContain(marker);
  }
}

/** Read every row of every table as text. */
function* selectEveryRow() {
  const sql = yield* SqlClient.SqlClient;

  const tables = yield* sql<{
    /** Receive the name of one table. */
    name: string;
  }>`select tablename as name from pg_tables where schemaname='public'`;

  /** Read the rows of one table. */
  function rowsOf({ name }: (typeof tables)[number]) {
    return sql<{
      /** Receive one row with all its columns. */
      line: string;
    }>`select entry::text as line from ${sql(name)} as entry`;
  }

  const rows = yield* Effect.forEach(tables, rowsOf);

  /** Select the text of one row. */
  function lineOf({ line }: (typeof rows)[number][number]) {
    return line;
  }

  /** Join the rows of all tables. */
  function allLines() {
    return rows.flat().map(lineOf);
  }

  return allLines();
}

/** Bind approvals, calls and reads to the current database of the suite. */
function clientFor({ database }: DatabaseFixture) {
  /** Install the schema. */
  async function installSchema() {
    await database().runPromise(migrate);
  }

  /** Submit one approval event with facts that match its terms. */
  function decide(
    event:
      /** Ask for the approval. */
      | "request"
      /** Accept the request. */
      | "approve"
      /** Check the consumed approval again. */
      | "retry",
    scope: Approval["scope"],
  ) {
    const callerRole = event === "approve" ? "approver" : "operator";

    return database().runPromise(
      decideApproval(
        {
          event,
          scope,
        },
        Effect.succeed(factsFor(scope, callerRole)),
      ),
    );
  }

  /** Consume an approval for one request key and pair it with the write. */
  async function approve(
    key: string,
    write: RemoteWrite = commentWrite,
    terms: object = {},
  ): Promise<HostCommand> {
    const intent = intentFor(key, write);

    const scope = scopeFor(key, intent, terms);

    await decide("request", scope);

    const { operationId } = await decide("approve", scope);

    if (operationId === undefined) {
      throw Error("The approval was not consumed");
    }

    return {
      intent,
      scope,
      grant: operationId,
      payload: bytesOf(write.content),
    };
  }

  /** Perform the write. */
  function run(command: HostCommand, services: HostServices) {
    return database().runPromise(answered(runHostOperation(command, services)));
  }

  /** Settle the write. */
  function reconcile(command: HostCommand, services: HostServices) {
    return database().runPromise(answered(reconcileHostOperation(command, services)));
  }

  /** Perform the write on a clock that the test controls. */
  function runOn({ clock }: FrozenClock, command: HostCommand, services: HostServices) {
    const call = answered(runHostOperation(command, services));

    return database().runPromise(Effect.provideService(call, Clock.Clock, clock));
  }

  /** Read the state of every stored operation. */
  async function operations() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select operation_id,state,receipt from tessera_host_operations order by request_id`,
    );
  }

  /** Read what every stored operation recorded about its write. */
  async function records() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select approval_id,intent,input_digest from tessera_host_operations`,
    );
  }

  /** Build the step that revokes the approval of one command. */
  async function revocationOf({ scope }: HostCommand): Promise<Effect.Effect<void>> {
    const sql = await database().runPromise(SqlClient.SqlClient);

    const update = sql`update tessera_approvals set status='revoked'
      where approval_id=${scope.approvalId}`;

    return Effect.asVoid(Effect.orDie(update));
  }

  /** Read every column of every stored operation. */
  async function storedRows() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(sql`select * from tessera_host_operations order by request_id`);
  }

  /** Read every row of the audit trail as text, whatever project and request it names. */
  async function auditRows() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(sql`select entry::text as line from tessera_audit as entry`);
  }

  /** Read the reasons of the refused writes of one command. */
  async function refusals({ intent }: HostCommand) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select reason from tessera_audit
        where request_id=${intent.requestId} and event='write' order by id`,
    );
  }

  /** Read the entries that the calls of one command leave in the audit trail. */
  async function trail({ intent }: HostCommand) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select actor_id,event,result,reason from tessera_audit
        where project_id=${intent.projectId} and request_id=${intent.requestId}
        and event in ('write','result') order by id`,
    );
  }

  /** Read each denied entry of one command, including those of the attempt trail. */
  async function denials({ intent }: HostCommand) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select event,reason from tessera_audit
        where project_id=${intent.projectId} and request_id=${intent.requestId}
        and result='denied' order by id`,
    );
  }

  /** Read where the calls of one command are audited, whatever project their entries name. */
  async function callerTrail({ intent }: HostCommand) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select project_id,actor_id,target,event,result,reason from tessera_audit
        where request_id=${intent.requestId} and event in ('write','result') order by id`,
    );
  }

  /** Read every row of the database. */
  function everyRow() {
    return database().runPromise(Effect.gen(selectEveryRow));
  }

  /** Move the expiry of the approval into the past. */
  async function expire(command: HostCommand): Promise<HostCommand> {
    const sql = await database().runPromise(SqlClient.SqlClient);

    await database().runPromise(
      sql`update tessera_approvals set scope=jsonb_set(scope,'{expiresAt}','1')
        where approval_id=${command.scope.approvalId}`,
    );

    return {
      ...command,
      scope: {
        ...command.scope,
        expiresAt: 1,
      },
    };
  }

  /** Let time pass for the database and for the host. */
  async function elapse({ world }: Scene, milliseconds: number) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    await database().runPromise(
      sql`update tessera_host_operations
        set first_dispatched_at=first_dispatched_at-${milliseconds}*interval '1 millisecond'`,
    );

    world.now += milliseconds;
  }

  return {
    installSchema,
    decide,
    approve,
    run,
    reconcile,
    runOn,
    revocationOf,
    operations,
    records,
    storedRows,
    auditRows,
    refusals,
    trail,
    denials,
    callerTrail,
    everyRow,
    expire,
    elapse,
  };
}

/** Supply the database steps of the tests. */
type Client = ReturnType<typeof clientFor>;

/** The intent is durable before the host acts. */
function verifyRecord({ approve, run, operations, records, everyRow }: Client) {
  /** Select one held write. */
  type HeldWrite = {
    /** Name the case. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** List the contents that stay out of the database after the outcome. */
    readonly hidden: readonly string[];
  };

  it.each<HeldWrite>([
    {
      name: "a ref update",
      write: refWrite,
      // The receipt holds the new revision of the ref, which equals the payload.
      hidden: [],
    },
    {
      name: "a comment",
      write: commentWrite,
      hidden: [commentWrite.content],
    },
  ])(
    "$name is recorded as dispatched before the host acts, and then observed",
    /** The row holds the intent and the grant, and never the payload. */
    async function recordBeforeDispatch({ write, hidden }) {
      const scene = sceneWith();

      const command = await approve("first", write);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const call = run(command, servicesFor(scene, command));

      await heldAtHost(gate, call);

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await records(), [
        {
          approval_id: command.scope.approvalId,
          intent: command.intent,
          input_digest: hostInputDigest(command.intent),
        },
      ]);

      expectValue(trafficOf(scene), traffic(1, 0));

      expectOmitted(await everyRow(), command.grant, [write.content]);

      await Effect.runPromise(gate.open);

      expectValue(await call, observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);

      expectOmitted(await everyRow(), command.grant, hidden);
    },
  );
}

/** Two participants never repeat an effect. */
function verifyTwoClients({
  approve,
  run,
  reconcile,
  operations,
  refusals,
  trail,
  denials,
}: Client) {
  it(
    "two racing runs of one command give one row, one request and one effect",
    /** The loser learns nothing false, and a later run returns the receipt. */
    async function raceRuns() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const answers = await Promise.all([run(command, services), run(command, services)]);

      expectOneWinner(answers, observedBy(scene, command));

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a run during a held request is uncertain and sends nothing",
    /** The first run still completes. */
    async function runBesideHeldRequest() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const first = run(command, services);

      await heldAtHost(gate, first);

      expectValue(await run(command, services), uncertain);

      expectValue(trafficOf(scene), traffic(1, 0));

      await Effect.runPromise(gate.open);

      expectValue(await first, observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a reconciliation beside a held request changes nothing, and the sender completes",
    /** Without a proof the reconciliation leaves the ticket of the sender current. */
    async function keepSenderCurrent() {
      const scene = sceneWith({
        storesOperation: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const first = run(command, services);

      await heldAtHost(gate, first);

      expectValue(await reconcile(command, services), uncertain);

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(trafficOf(scene), traffic(1, 0));

      await Effect.runPromise(gate.open);

      expectValue(await first, observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a reconciliation that lost its place is stale, and its successor settles the write",
    /** The second one closes the request of the first one before it sends its own. */
    async function fenceReconciliation() {
      const scene = sceneWith({
        storesOperation: true,
        finalAbsence: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      scene.host.loseNextRequest();

      expectValue(await run(command, services), uncertain);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const first = reconcile(command, services);

      await heldAtHost(gate, first);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      await Effect.runPromise(gate.open);

      expectValue(await first, refusedAs("stale"));

      expectValue(trafficOf(scene), traffic(3, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  /** Hold one reconciliation, let a second one settle the write, and then end a read access. */
  async function reconcileAcrossLostRead() {
    const scene = sceneWith({
      storesOperation: true,
      finalAbsence: true,
    });

    const command = await approve("first");

    const services = servicesFor(scene, command);

    scene.host.loseNextRequest();

    const unanswered = await run(command, services);

    const gate = await Effect.runPromise(scene.host.holdNext());

    const first = reconcile(command, services);

    await heldAtHost(gate, first);

    const successor = await reconcile(command, services);

    scene.world.readable.delete("widgets");

    await Effect.runPromise(gate.open);

    const late = await first;

    return {
      scene,
      command,
      unanswered,
      successor,
      late,
      counts: trafficOf(scene),
      rows: await operations(),
      deniedEntries: await denials(command),
    };
  }

  /** Require a forbidden late answer, one effect, and the lost place only in the audit. */
  function expectHiddenLostPlace({
    scene,
    command,
    unanswered,
    successor,
    late,
    counts,
    rows,
    deniedEntries,
  }: Awaited<ReturnType<typeof reconcileAcrossLostRead>>) {
    expectValue(unanswered, uncertain);

    expectValue(successor, observedBy(scene, command));

    expectValue(late, refusedAs("forbidden"));

    expectValue(counts, traffic(3, 1));

    expectValue(rows, [observedRow(scene, command)]);

    // A stored absence takes a number too, so the held call sent attempt 3 after attempt 1. The
    // audit keeps the lost place that the caller is not told about.
    expectValue(deniedEntries, [
      {
        event: "settle",
        reason: "stale attempt 3",
      },
      {
        event: "result",
        reason: "forbidden",
      },
    ]);
  }

  it(
    "a reconciliation that lost its place is forbidden once its read access ends",
    /** The stale step must not tell a caller without access that the operation moved on. */
    async function hideLostPlace() {
      const lostPlace = await reconcileAcrossLostRead();

      expectHiddenLostPlace(lostPlace);
    },
  );

  /** Change one input of a stored command. */
  type ChangedInput = {
    /** Name the input. */
    readonly name: string;

    /** Change the command under the same request key. */
    readonly change: (command: HostCommand) => HostCommand;
  };

  /** Send other bytes and name their digest. */
  function changePayload(command: HostCommand): HostCommand {
    const payload = bytesOf("another comment");

    return {
      ...command,
      payload,
      intent: {
        ...command.intent,
        payloadDigest: sha256(payload),
      },
    };
  }

  /** Aim at another object. */
  function changeLocator(command: HostCommand): HostCommand {
    return {
      ...command,
      intent: {
        ...command.intent,
        locator: "changes/8/comments",
      },
    };
  }

  /** Aim at another repository. */
  function changeDestination(command: HostCommand): HostCommand {
    return {
      ...command,
      intent: {
        ...command.intent,
        destination: {
          ...command.intent.destination,
          alias: "sprockets",
          repositoryId: "900004",
        },
      },
    };
  }

  it.each<ChangedInput>([
    {
      name: "payload",
      change: changePayload,
    },
    {
      name: "locator",
      change: changeLocator,
    },
    {
      name: "destination",
      change: changeDestination,
    },
  ])(
    "the same key with another $name is an audited conflict without a request",
    /** Both functions refuse, and the stored command keeps its receipt. */
    async function refuseChangedCommand({ change }) {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      const changed = change(command);

      expectValue(await run(changed, services), refusedAs("conflict"));

      expectValue(await reconcile(changed, services), refusedAs("conflict"));

      expectValue(await refusals(command), [
        {
          reason: "conflict",
        },
        {
          reason: "conflict",
        },
      ]);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a conflict is forbidden without read access to a stored alias",
    /** The changed command names only readable aliases, but the stored one does not. */
    async function hideConflict() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      const changed = changeDestination(command);

      expectValue(await run(changed, services), refusedAs("conflict"));

      scene.world.readable.delete("widgets");

      expectValue(await run(changed, services), refusedAs("forbidden"));

      // The stored source alias still answers, so the forbidden call names its caller.
      expectValue(await trail(command), [
        {
          actor_id: owner,
          event: "write",
          result: "denied",
          reason: "conflict",
        },
        forbiddenEntry("write", owner),
      ]);

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** A lost store never leads to a second request. */
function verifyLostStore(
  { approve, decide, run, reconcile, operations }: Client,
  { disconnectDatabase, reopenDatabase, reconnect }: DatabaseFixture,
) {
  /** Bring the store back with a new connection pool. */
  async function restoreStore() {
    reopenDatabase();

    await reconnect();
  }

  it(
    "a store lost before the reservation leaves the approval usable and sends nothing",
    /** The retry of the decision gives the same grant, and the run sends once. */
    async function loseStoreBeforeReservation() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      disconnectDatabase();

      expectStoreFailure(await run(command, services));

      expectValue(trafficOf(scene), traffic(0, 0));

      await restoreStore();

      expectValue(await operations(), []);

      expectValue(await decide("retry", command.scope), {
        result: "valid",
        operationId: command.grant,
      });

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it(
    "a store lost between reservation and mark keeps a recorded row and sends nothing",
    /** After the return the recorded intent is sent once. */
    async function loseStoreBeforeMark() {
      const scene = sceneWith();

      const command = await approve("first");

      const losing = servicesFor(scene, command, {
        confirm: confirmingAfter(disconnectDatabase),
      });

      expectStoreFailure(await run(command, losing));

      expectValue(trafficOf(scene), traffic(0, 0));

      await restoreStore();

      expectValue(await operations(), [rowOf(command, "recorded")]);

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it(
    "a store lost after the reply leaves an open request that only reconciliation settles",
    /** A run sends nothing, and a reconcile attributes the effect. */
    async function loseStoreAfterReply() {
      const scene = sceneWith({
        storesOperation: true,
      });

      const command = await approve("first");

      const losing = servicesFor(scene, command, {
        adapter: actingAfterReply(scene.host.comments, Effect.sync(disconnectDatabase)),
      });

      expectStoreFailure(await run(command, losing));

      expectValue(trafficOf(scene), traffic(1, 1));

      await restoreStore();

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), uncertain);

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** Each request and each answer needs current authority. */
function verifyAuthority(client: Client) {
  const { approve, run, reconcile, operations, refusals, trail, expire } = client;

  /** Take authority away between reservation and dispatch. */
  type LostAuthority = {
    /** Name the loss. */
    readonly name: string;

    /** Change the trusted facts. */
    readonly lose: (world: World) => void;
  };

  /** Replace the live policy. */
  function changePolicy(world: World) {
    world.policy = "policy-2";
  }

  /** Take the writing role from the actor. */
  function loseRole(world: World) {
    world.role = "reviewer";
  }

  it.each<LostAuthority>([
    {
      name: "a changed policy",
      lose: changePolicy,
    },
    {
      name: "a lost role",
      lose: loseRole,
    },
  ])(
    "$name before the send gives approval without a request",
    /** An untouched command passes first, while the changed one stays recorded. */
    async function refuseSendWithoutAuthority({ lose }) {
      const scene = sceneWith();

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      const command = await approve("ended");

      /** Lose the authority of this test. */
      function loseNow() {
        lose(scene.world);
      }

      const services = servicesFor(scene, command, {
        confirm: confirmingAfter(loseNow),
      });

      expectValue(await run(command, services), refusedAs("approval"));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, control), rowOf(command, "recorded")]);
    },
  );

  it(
    "an approval that expired after a stopped attempt gives approval without a request",
    /** The recorded operation needs a valid approval at the time of its request. */
    async function refuseExpiredSend() {
      const scene = sceneWith();

      const command = await approve("ended");

      const refusal = new RepositoryDenied({
        reason: "principal",
      });

      const stopping = servicesFor(scene, command, {
        confirm: refusingAlias("widgets", refusal),
      });

      expectValue(await run(command, stopping), {
        failed: refusal,
      });

      const expired = await expire(command);

      expectValue(await run(expired, servicesFor(scene, expired)), refusedAs("approval"));

      expectValue(trafficOf(scene), traffic(0, 0));

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, control), rowOf(command, "recorded")]);
    },
  );

  it.each<[string, object]>([
    [
      "action",
      {
        action: "repository.read",
      },
    ],
    [
      "candidate",
      {
        candidate: "rev-other",
      },
    ],
    [
      "target",
      {
        target: "sprockets",
      },
    ],
    [
      "input digest",
      {
        inputDigest: "0".repeat(64),
      },
    ],
  ])(
    "an approval for another %s gives approval without a row or a request",
    /** An approval with matching terms passes first. */
    async function refuseOtherTerms(_name, terms) {
      const scene = sceneWith();

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      const command = await approve("other", commentWrite, terms);

      expectValue(await run(command, servicesFor(scene, command)), refusedAs("approval"));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, control)]);
    },
  );

  /** Misuse the payload or the adapter of an approved command. */
  type Mismatch = {
    /** Name the mismatch. */
    readonly name: string;

    /** Replace the bytes of the command. */
    readonly command: (command: HostCommand) => HostCommand;

    /** Replace a service. */
    readonly services: (scene: Scene) => Partial<HostServices>;
  };

  /** Keep the command as approved. */
  function sameCommand(command: HostCommand) {
    return command;
  }

  /** Keep every service. */
  function sameServices() {
    return {};
  }

  /** Attach bytes that the intent does not name. */
  function otherBytes(command: HostCommand): HostCommand {
    return {
      ...command,
      payload: bytesOf("unapproved bytes"),
    };
  }

  /** Use the adapter of another action. */
  function otherAdapter({ host }: Scene) {
    return {
      adapter: host.refs,
    };
  }

  it.each<Mismatch>([
    {
      name: "other payload bytes",
      command: otherBytes,
      services: sameServices,
    },
    {
      name: "an adapter for another action",
      command: sameCommand,
      services: otherAdapter,
    },
  ])(
    "$name: approval is refused without a row or a request",
    /** Both functions refuse and audit, and the unchanged command passes afterwards. */
    async function refuseMismatch(mismatch) {
      const scene = sceneWith();

      const command = await approve("first");

      const misused = mismatch.command(command);

      const services = servicesFor(scene, command, mismatch.services(scene));

      expectValue(await run(misused, services), refusedAs("approval"));

      expectValue(await reconcile(misused, services), refusedAs("approval"));

      expectValue(await refusals(command), [
        {
          reason: "approval",
        },
        {
          reason: "approval",
        },
      ]);

      expectValue(await operations(), []);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await run(command, servicesFor(scene, command)), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  /** Keep the adapter of the action and replace some of its fields. */
  function adapterWith(adapter: HostAdapter, change: object): HostAdapter {
    return {
      ...adapter,
      ...change,
    };
  }

  it.each<[string, object]>([
    [
      "API address",
      {
        apiRoot: "https://git.example.test/api/v5",
      },
    ],
    [
      "account",
      {
        principalId: "900999",
      },
    ],
    [
      "installation",
      {
        installation: "other-forge",
      },
    ],
    [
      "settings",
      {
        settings: "d".repeat(64),
      },
    ],
  ])(
    "an adapter of another %s gives approval without a row or a request",
    /** Both functions refuse and audit, and the right adapter then sends the same command. */
    async function refuseOtherIdentity(_name, change) {
      const scene = sceneWith();

      const command = await approve("first");

      const misused = servicesFor(scene, command, {
        adapter: adapterWith(scene.host.comments, change),
      });

      expectValue(await run(command, misused), refusedAs("approval"));

      expectValue(await reconcile(command, misused), refusedAs("approval"));

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await operations(), []);

      expectValue(await trail(command), [uncoveredEntry, uncoveredEntry]);

      expectValue(await run(command, servicesFor(scene, command)), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it.each<[string, RemoteWrite]>([
    [
      "source",
      {
        ...commentWrite,
        source: {
          ...source,
          projectId: "PROJECT-other",
        },
      },
    ],
    [
      "destination",
      {
        ...commentWrite,
        destination: {
          ...destination,
          projectId: "PROJECT-other",
        },
      },
    ],
  ])(
    "a %s saved under another project gives approval without a row or a request",
    /** The approval and the confirmation accept it, and only the saved project refuses. */
    async function refuseOtherSavedProject(_name, write) {
      const scene = sceneWith();

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      // The terms follow the changed intent, so the approval covers exactly this write.
      const command = await approve("moved", write);

      expectValue(await run(command, servicesFor(scene, command)), refusedAs("approval"));

      expectValue(await trail(command), [uncoveredEntry]);

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, control)]);
    },
  );

  it.each<LostRead>(lostReads)(
    "a call without read access to $name still asks both aliases in order",
    /** A denial ends no check early, and the restored access then completes the write. */
    async function askEveryAlias({ aliases }) {
      const scene = sceneWith();

      const command = await approve("first");

      const asked: string[] = [];

      const services = servicesFor(scene, command, {
        read: recordingAccess(scene.world, asked),
      });

      loseReads(scene.world, aliases);

      expectValue(await run(command, services), refusedAs("forbidden"));

      expectValue(asked.splice(0), ["gadgets", "widgets"]);

      restoreReads(scene.world, aliases);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(asked, ["gadgets", "widgets", "gadgets", "widgets", "gadgets", "widgets"]);
    },
  );

  it.each<LostRead>(lostReads)(
    "read access to $name lost during the request withholds the receipt",
    /** The effect is stored, and the receipt returns with the access. */
    async function withholdReceipt({ aliases, actor }) {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const call = run(command, services);

      await heldAtHost(gate, call);

      loseReads(scene.world, aliases);

      await Effect.runPromise(gate.open);

      expectValue(await call, refusedAs("forbidden"));

      expectValue(await operations(), [observedRow(scene, command)]);

      expectValue(await trail(command), [forbiddenEntry("result", actor)]);

      expectValue(await run(command, services), refusedAs("forbidden"));

      expectValue(await trail(command), [
        forbiddenEntry("result", actor),
        forbiddenEntry("write", actor),
      ]);

      restoreReads(scene.world, aliases);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it.each(["gadgets", "widgets"])(
    "read access to %s lost after a missing reply withholds the outcome from every call",
    /** The outcome stays open until the access returns, and then the effect is attributed. */
    async function withholdOpenOutcome(alias) {
      const scene = sceneWith({
        storesOperation: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      scene.host.loseNextReply();

      expectValue(await run(command, services), uncertain);

      scene.world.readable.delete(alias);

      expectValue(await run(command, services), refusedAs("forbidden"));

      expectValue(await reconcile(command, services), refusedAs("forbidden"));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      scene.world.readable.add(alias);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  /** Select the repositories of one write and the read checks before each answer. */
  type ReadChecks = {
    /** Name the case. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** List the aliases of one complete check in order. */
    readonly aliases: readonly string[];
  };

  it.each<ReadChecks>([
    {
      name: "two repositories",
      write: commentWrite,
      aliases: ["gadgets", "widgets"],
    },
    {
      name: "one repository as source and destination",
      write: {
        ...commentWrite,
        source: destination,
      },
      aliases: ["widgets", "widgets"],
    },
  ])(
    "$name: read access is checked before the lookup, in the mark and before the outcome",
    /** Each check asks for the source and the destination. */
    async function checkBothSidesThrice({ write, aliases }) {
      const scene = sceneWith();

      const command = await approve("first", write);

      const asked: string[] = [];

      const services = servicesFor(scene, command, {
        read: recordingAccess(scene.world, asked),
      });

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(asked, [...aliases, ...aliases, ...aliases]);
    },
  );

  it(
    "another actor is forbidden whether or not the operation exists",
    /** Both functions answer alike and audit each refusal. */
    async function hideOperationFromStranger() {
      const scene = sceneWith();

      const stored = await approve("stored");

      const unstored = await approve("unstored");

      const services = servicesFor(scene, stored);

      expectValue(await run(stored, services), observedBy(scene, stored));

      scene.world.actorId = "ACTOR-other";

      expectValue(await run(stored, services), refusedAs("forbidden"));

      expectValue(await run(unstored, servicesFor(scene, unstored)), refusedAs("forbidden"));

      expectValue(await reconcile(stored, services), refusedAs("forbidden"));

      expectValue(await reconcile(unstored, servicesFor(scene, unstored)), refusedAs("forbidden"));

      const twice = [
        {
          reason: "forbidden",
        },
        {
          reason: "forbidden",
        },
      ];

      expectValue(await refusals(stored), twice);

      expectValue(await refusals(unstored), twice);

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, stored)]);
    },
  );

  it.each(["gadgets", "widgets"])(
    "a refused confirmation of %s is returned and audited without a request",
    /** Later the same command sends once. */
    async function stopUnconfirmed(alias) {
      const scene = sceneWith();

      const command = await approve("first");

      const refusal = new RepositoryDenied({
        reason: "repository",
      });

      const stopping = servicesFor(scene, command, {
        confirm: refusingAlias(alias, refusal),
      });

      expectValue(await run(command, stopping), {
        failed: refusal,
      });

      expectValue(await refusals(command), [
        {
          reason: "repository",
        },
      ]);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await operations(), [rowOf(command, "recorded")]);

      expectValue(await run(command, servicesFor(scene, command)), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it(
    "after expiry reconciliation returns an existing effect but never sends again",
    /** A lost reply stays attributable, while a proven absent request needs a new approval. */
    async function reconcileAfterExpiry() {
      const scene = sceneWith({
        storesOperation: true,
        finalAbsence: true,
      });

      const delivered = await approve("delivered");

      const dropped = await approve("dropped");

      scene.host.loseNextReply();

      expectValue(await run(delivered, servicesFor(scene, delivered)), uncertain);

      scene.host.loseNextRequest();

      expectValue(await run(dropped, servicesFor(scene, dropped)), uncertain);

      const expiredDelivered = await expire(delivered);

      const expiredDropped = await expire(dropped);

      expectValue(
        await reconcile(expiredDelivered, servicesFor(scene, expiredDelivered)),
        observedBy(scene, delivered),
      );

      expectValue(
        await reconcile(expiredDropped, servicesFor(scene, expiredDropped)),
        refusedAs("approval"),
      );

      expectValue(trafficOf(scene), traffic(2, 1));

      expectValue(await operations(), [observedRow(scene, delivered), rowOf(dropped, "absent")]);
    },
  );
}

/** A later call of an operation that can still send needs terms that cover the write. */
function verifyRepeatedTerms(client: Client) {
  const { approve, run, reconcile, operations, storedRows, auditRows, trail } = client;

  /** Stop the first run at a refused confirmation, which leaves the write recorded. */
  async function stopRecorded(scene: Scene, command: HostCommand) {
    const refusal = new RepositoryDenied({
      reason: "repository",
    });

    const stopping = servicesFor(scene, command, {
      confirm: refusingAlias("widgets", refusal),
    });

    expectValue(await run(command, stopping), {
      failed: refusal,
    });
  }

  /** Lose the first request, then the read access of its recovery, which leaves it absent. */
  async function stopAbsent(scene: Scene, command: HostCommand) {
    scene.host.loseNextRequest();

    expectValue(await run(command, servicesFor(scene, command)), uncertain);

    /** Withdraw the access while the host is observed. */
    function loseAccess() {
      scene.world.readable.delete("widgets");
    }

    const losing = servicesFor(scene, command, {
      adapter: observingThen(scene.host.comments, Effect.sync(loseAccess)),
    });

    expectValue(await reconcile(command, losing), refusedAs("forbidden"));

    scene.world.readable.add("widgets");
  }

  /** Describe an operation that a later call can still send. */
  type OpenOperation = {
    /** Bring the operation into its state. */
    readonly stop: (scene: Scene, command: HostCommand) => Promise<void>;

    /** Supply the audit entry that reaching the state leaves. */
    readonly entry: object;

    /** List the attempts that left before the state was reached. */
    readonly sent: readonly number[];

    /** List all attempts after the unchanged command sent the write. */
    readonly settled: readonly number[];
  };

  const recordedOperation: OpenOperation = {
    stop: stopRecorded,
    entry: unconfirmedEntry,
    sent: [],
    settled: [1],
  };

  const absentOperation: OpenOperation = {
    stop: stopAbsent,
    entry: forbiddenEntry("write", owner),
    sent: [1],
    settled: [1, 3],
  };

  const freeTextRequest = {
    requestId: "private scope text",
  };

  const otherProject = {
    projectId: "PROJECT-other",
  };

  it.each<[string, string, OpenOperation, object]>([
    ["recorded", "free text as the request", recordedOperation, freeTextRequest],
    ["recorded", "another project", recordedOperation, otherProject],
    ["absent", "free text as the request", absentOperation, freeTextRequest],
    ["absent", "another project", absentOperation, otherProject],
  ])(
    "a %s write reconciled under terms with %s gives approval and keeps them out of the audit",
    /** Nothing leaves or changes, and the unchanged command then sends the write. */
    async function refuseOtherTerms(_state, _term, operation, terms) {
      const scene = sceneWith({
        finalAbsence: true,
      });

      const command = await approve("first");

      await operation.stop(scene, command);

      expectValue(scene.host.requests(), requestsOf(command, operation.sent));

      const before = await storedRows();

      const changed: HostCommand = {
        ...command,
        scope: {
          ...command.scope,
          ...terms,
        },
      };

      // The facts follow the changed terms, so an unchecked term would reach the audit trail.
      const services = servicesFor(scene, changed);

      expectValue(await reconcile(changed, services), refusedAs("approval"));

      expectValue(scene.host.requests(), requestsOf(command, operation.sent));

      expectValue(await storedRows(), before);

      expectUnrecorded(await auditRows(), [freeTextRequest.requestId, otherProject.projectId]);

      expectValue(await trail(command), [operation.entry, uncoveredEntry]);

      expectValue(
        await reconcile(command, servicesFor(scene, command)),
        observedBy(scene, command),
      );

      expectValue(scene.host.requests(), requestsOf(command, operation.settled));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** Let a request that was held back reach the host. */
type LateArrival = () => Promise<unknown>;

/** Do nothing, because no request is held back. */
async function nothingArrives() {}

/** Lose the reply of the next request. */
async function loseTheReply({ host }: Scene) {
  host.loseNextReply();

  return nothingArrives;
}

/** Lose the next request. */
async function loseTheRequest({ host }: Scene) {
  host.loseNextRequest();

  return nothingArrives;
}

/** Hold the next request back after its sender gave up. */
async function delayTheRequest({ host }: Scene): Promise<LateArrival> {
  const late = await Effect.runPromise(host.delayNext());

  /** Let the request arrive. */
  function arrive() {
    return Effect.runPromise(late.release);
  }

  return arrive;
}

/** Change nothing before reconciliation. */
async function nothingHappens() {}

/** Set the ref back to the expected value. */
async function moveRefBack({ host }: Scene, { intent }: HostCommand) {
  host.moveRef(intent, "rev-old");
}

/** Move the ref to a value of somebody else. */
async function moveRefElsewhere({ host }: Scene, { intent }: HostCommand) {
  host.moveRef(intent, "rev-elsewhere");
}

/** Answer that no request had an effect. */
function answeredAbsent() {
  return absent;
}

/** Answer that the outcome stays open. */
function answeredUncertain() {
  return uncertain;
}

/** Describe the row of a command without any effect. */
function absentRow(_scene: Scene, command: HostCommand) {
  return rowOf(command, "absent");
}

/** Describe the row of a command whose request is open. */
function dispatchedRow(_scene: Scene, command: HostCommand) {
  return rowOf(command, "dispatched");
}

/** Name what one call returns and stores. */
type Ending = {
  /** Describe the answer of the call. */
  readonly answer: (scene: Scene, command: HostCommand) => Answer;

  /** Describe the stored row after the call. */
  readonly stored: (scene: Scene, command: HostCommand) => ReturnType<typeof rowOf>;
};

/** An adapter that prepares asks again, so a late or unauthorized request never leaves. */
function verifyPreparingSenders({ approve, run, runOn, operations, revocationOf }: Client) {
  /** Spend time on the clocks of the sender while its adapter prepares. */
  type Preparation = Ending & {
    /** Name the case. */
    readonly name: string;

    /** Move the wall clock by these milliseconds. */
    readonly wallMs: number;

    /** Move the monotonic clock by these milliseconds. */
    readonly monotonicMs: number;

    /** List the attempts that leave. */
    readonly sent: readonly number[];
  };

  it.each<Preparation>([
    {
      name: "ends one millisecond within the limit",
      wallMs: prepareWithinMs - 1,
      monotonicMs: prepareWithinMs - 1,
      answer: observedBy,
      stored: observedRow,
      sent: [1],
    },
    {
      name: "ends at the limit",
      wallMs: prepareWithinMs,
      monotonicMs: prepareWithinMs,
      answer: answeredAbsent,
      stored: absentRow,
      sent: [],
    },
    {
      name: "reaches the limit on the wall clock only",
      wallMs: prepareWithinMs,
      monotonicMs: 0,
      answer: answeredAbsent,
      stored: absentRow,
      sent: [],
    },
    {
      name: "reaches the limit on the monotonic clock only",
      wallMs: 0,
      monotonicMs: prepareWithinMs,
      answer: answeredAbsent,
      stored: absentRow,
      sent: [],
    },
  ])(
    "an adapter whose preparation $name sends only in time",
    /** The clocks move after the sender started the request and before the adapter asks. */
    async function limitPreparation({ wallMs, monotonicMs, answer, stored, sent }) {
      const scene = sceneWith();

      const command = await approve("first");

      const frozen = await Effect.runPromise(Effect.gen(buildFrozenClock));

      /** Let the preparation take its time. */
      function prepare() {
        frozen.move(wallMs, monotonicMs);
      }

      const preparing = servicesFor(scene, command, {
        adapter: askingBefore(scene.host.comments, Effect.sync(prepare)),
      });

      const observed = await runOn(frozen, command, preparing);

      expectValue(scene.host.requests(), requestsOf(command, sent));

      expectValue(observed, answer(scene, command));

      expectValue(scene.host.effects().length, sent.length);

      expectValue(await operations(), [stored(scene, command)]);
    },
  );

  /** End one authority while the adapter prepares. */
  type EndedAuthority = {
    /** Name the case. */
    readonly name: string;

    /** Build the step that ends the authority. */
    readonly end: (scene: Scene, command: HostCommand) => Promise<Effect.Effect<void>>;

    /** Describe the answer of the call. */
    readonly answer: Answer;
  };

  /** Build the step that takes the writing role from the actor. */
  async function losingRole({ world }: Scene) {
    /** Leave the actor a role that only reads. */
    function takeRole() {
      world.role = "reviewer";
    }

    return Effect.sync(takeRole);
  }

  /** Build the step that removes one repository from what the actor may read. */
  function losingRead(alias: string): EndedAuthority["end"] {
    /** Build the removal for one scene. */
    async function end({ world }: Scene) {
      /** Remove the alias. */
      function remove() {
        world.readable.delete(alias);
      }

      return Effect.sync(remove);
    }

    return end;
  }

  /** Build the step that revokes the approval. */
  function losingApproval(_scene: Scene, command: HostCommand) {
    return revocationOf(command);
  }

  it.each<EndedAuthority>([
    {
      name: "the writing role",
      end: losingRole,
      answer: absent,
    },
    {
      name: "read access to the source",
      end: losingRead("gadgets"),
      answer: refusedAs("forbidden"),
    },
    {
      name: "read access to the destination",
      end: losingRead("widgets"),
      answer: refusedAs("forbidden"),
    },
    {
      name: "the approval",
      end: losingApproval,
      answer: absent,
    },
  ])(
    "an adapter that loses $name while it prepares sends nothing",
    /** The row proves absence, and the outcome still needs read access. */
    async function stopUnauthorizedRequest({ end, answer }) {
      const scene = sceneWith();

      const command = await approve("first");

      const preparing = servicesFor(scene, command, {
        adapter: askingBefore(scene.host.comments, await end(scene, command)),
      });

      const observed = await run(command, preparing);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(observed, answer);

      expectValue(await operations(), [rowOf(command, "absent")]);
    },
  );

  it(
    "an adapter that prepares with unchanged authority sends once",
    /** This is the control of both tables above. */
    async function sendPreparedRequest() {
      const scene = sceneWith();

      const command = await approve("first");

      const preparing = servicesFor(scene, command, {
        adapter: askingBefore(scene.host.comments, Effect.void),
      });

      const observed = await run(command, preparing);

      expectValue(observed, observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** An adapter prepares a new write before its time limits start, and no other call. */
function verifyWritePreparation({ approve, run, reconcile, runOn, operations }: Client) {
  it(
    "an adapter prepares a new write once, before the host lookups and the mark",
    /** The log holds each step in the order of its start. */
    async function prepareFirst() {
      const scene = sceneWith();

      const command = await approve("first");

      const log: string[] = [];

      /** Note the committed mark. */
      function noteMark() {
        log.push("mark");
      }

      const services = servicesFor(scene, command, {
        adapter: preparingWith(recordingCalls(scene.host.comments, log), preparationIn(log)),
        confirm: recordingConfirmations(log),
        store: storeAfterMark(Effect.sync(noteMark)),
      });

      const observed = await run(command, services);

      expectValue(observed, observedBy(scene, command));

      expectValue(log, ["prepare", "gadgets", "widgets", "mark", "request"]);
    },
  );

  it(
    "a stored outcome returns without another preparation",
    /** Only the first call has something to send. */
    async function skipStoredOutcome() {
      const scene = sceneWith();

      const command = await approve("first");

      const log: string[] = [];

      const services = servicesFor(scene, command, {
        adapter: preparingWith(scene.host.comments, preparationIn(log)),
      });

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(log.splice(0), ["prepare"]);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(log, []);
    },
  );

  it(
    "a denied approval prepares nothing",
    /** Another approved write of the same adapter prepares once. */
    async function skipDeniedWrite() {
      const scene = sceneWith();

      const denied = await approve("first");

      const allowed = await approve("second");

      const log: string[] = [];

      const adapter = preparingWith(scene.host.comments, preparationIn(log));

      scene.world.role = "reviewer";

      const refused = await run(
        denied,
        servicesFor(scene, denied, {
          adapter,
        }),
      );

      expectValue(refused, refusedAs("approval"));

      expectValue(log, []);

      scene.world.role = "implementer";

      const observed = await run(
        allowed,
        servicesFor(scene, allowed, {
          adapter,
        }),
      );

      expectValue(observed, observedBy(scene, allowed));

      expectValue(log, ["prepare"]);
    },
  );

  it(
    "an uncertain operation that is only observed prepares nothing again",
    /** The reply is lost and the host answers no observation. */
    async function skipObservedOnly() {
      const scene = sceneWith();

      const command = await approve("first");

      const log: string[] = [];

      const services = servicesFor(scene, command, {
        adapter: preparingWith(unobservable(scene.host.comments), preparationIn(log)),
      });

      scene.host.loseNextRequest();

      expectValue(await run(command, services), uncertain);

      expectValue(log.splice(0), ["prepare"]);

      expectValue(await reconcile(command, services), uncertain);

      expectValue(await run(command, services), uncertain);

      expectValue(log, []);
    },
  );

  it(
    "five minutes of preparation leave the write its complete time",
    /** After the mark the adapter still spends all but one millisecond of its limit. */
    async function keepCompleteTime() {
      const scene = sceneWith();

      const command = await approve("first");

      const frozen = await Effect.runPromise(Effect.gen(buildFrozenClock));

      const log: string[] = [];

      /** Spend five minutes on both clocks before the write starts. */
      function spendFiveMinutes() {
        log.push("prepare");

        frozen.move(5 * minute, 5 * minute);
      }

      /** Spend all but one millisecond of the limit before the adapter asks. */
      function spendAlmostAll() {
        frozen.move(prepareWithinMs - 1, prepareWithinMs - 1);
      }

      const asking = askingBefore(scene.host.comments, Effect.sync(spendAlmostAll));

      const services = servicesFor(scene, command, {
        adapter: preparingWith(asking, Effect.sync(spendFiveMinutes)),
      });

      const observed = await runOn(frozen, command, services);

      expectValue(log, ["prepare"]);

      expectValue(observed, observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** A sender that stops between its mark and its request never adds a second effect. */
function verifyPausedSenders({ approve, run, reconcile, runOn, operations, elapse }: Client) {
  it(
    "a paused sender is refused by the host after a successor proves absence",
    /** The successor sends attempt 3 while attempt 1 is still unsent. */
    async function refusePausedAttempt() {
      const scene = sceneWith({
        finalAbsence: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const pause = await Effect.runPromise(Effect.gen(buildPause));

      const pausing = servicesFor(scene, command, {
        store: storeAfterMark(pause.wait),
      });

      const sender = run(command, pausing);

      await heldAtHost(pause, sender);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      await Effect.runPromise(pause.open);

      expectValue(await sender, refusedAs("stale"));

      expectValue(scene.host.requests(), requestsOf(command, [3, 1]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  /** Choose which time passes for the paused sender. */
  type ClockMove = {
    /** Name the case. */
    readonly name: string;

    /** Move the wall clock by these milliseconds. */
    readonly wallMs: number;

    /** Move the monotonic clock by these milliseconds. */
    readonly monotonicMs: number;
  };

  it.each<ClockMove>([
    {
      name: "only the wall clock moves",
      wallMs: 2 * minute,
      monotonicMs: 0,
    },
    {
      name: "only the monotonic clock moves",
      wallMs: 0,
      monotonicMs: 2 * minute,
    },
  ])(
    "a paused sender on an idempotent host sends nothing once $name",
    /** The host has forgotten the ID, and the ref accepts the same update again. */
    async function stopLateRepeat({ wallMs, monotonicMs }) {
      const scene = sceneWith({
        idempotencyMs: minute,
      });

      const command = await approve("first", refWrite);

      const services = servicesFor(scene, command);

      const frozen = await Effect.runPromise(Effect.gen(buildFrozenClock));

      const pause = await Effect.runPromise(Effect.gen(buildPause));

      const pausing = servicesFor(scene, command, {
        store: storeAfterMark(pause.wait),
      });

      const sender = runOn(frozen, command, pausing);

      await heldAtHost(pause, sender);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      await elapse(scene, 2 * minute);

      await moveRefBack(scene, command);

      frozen.move(wallMs, monotonicMs);

      await Effect.runPromise(pause.open);

      expectValue(await sender, refusedAs("stale"));

      expectValue(scene.host.requests(), requestsOf(command, [2]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  /** Delay one sender between its mark and its request. */
  type LateSend = Ending & {
    /** Name the case. */
    readonly name: string;

    /** Move both clocks by these milliseconds after the mark. */
    readonly delayMs: number;

    /** List the attempts that leave during the run. */
    readonly sent: readonly number[];

    /** List all attempts after a later reconciliation. */
    readonly settled: readonly number[];

    /** Count the notes of a sender that nothing confirmed in time. */
    readonly noted: number;
  };

  it.each<LateSend>([
    {
      name: "one millisecond within the limit",
      delayMs: sendWithinMs - 1,
      answer: observedBy,
      stored: observedRow,
      sent: [1],
      settled: [1],
      noted: 0,
    },
    {
      name: "at the limit",
      delayMs: sendWithinMs,
      answer: answeredAbsent,
      stored: absentRow,
      sent: [],
      settled: [3],
      noted: 1,
    },
  ])(
    "a sender $name gives one effect after reconciliation",
    /** A sender beyond the limit sends nothing, which proves absence for a first attempt. */
    async function limitLateSend({ delayMs, answer, stored, sent, settled, noted }) {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const frozen = await Effect.runPromise(Effect.gen(buildFrozenClock));

      /** Let the delay pass on both clocks. */
      function passDelay() {
        frozen.move(delayMs, delayMs);
      }

      let notes = 0;

      /** Count one note of the sender. */
      function countNote() {
        notes += 1;
      }

      const delayed = servicesFor(scene, command, {
        store: storeAfterMark(Effect.sync(passDelay)),
        noteUnconfirmed: Effect.sync(countNote),
      });

      const first = await runOn(frozen, command, delayed);

      expectValue(scene.host.requests(), requestsOf(command, sent));

      expectValue(first, answer(scene, command));

      expectValue(notes, noted);

      expectValue(await operations(), [stored(scene, command)]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, settled));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "an early reconciliation keeps the proof of a reply that is still on its way",
    /** Without a stored ID only the reply of the sender can attribute the effect. */
    async function keepLateReply() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const pause = await Effect.runPromise(Effect.gen(buildPause));

      const holding = servicesFor(scene, command, {
        adapter: actingAfterReply(scene.host.comments, pause.wait),
      });

      const sender = run(command, holding);

      await heldAtHost(pause, sender);

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await reconcile(command, services), uncertain);

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      await Effect.runPromise(pause.open);

      expectValue(await sender, observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** A receipt and a request need the original reader of the original repositories. */
function verifyReadIdentity(client: Client) {
  const { approve, run, reconcile, operations, trail, callerTrail } = client;

  /** Describe a session that did not create the write. */
  type Stranger = {
    /** Name the session in the case title. */
    readonly name: string;

    /** Change who asks and what the session may read. */
    readonly arrive: (world: World) => void;

    /** Describe the audit entry of a refused call of this session. */
    readonly entry: object;
  };

  /** Let another actor of the project read both aliases. */
  function anotherReader(world: World) {
    world.readers.add("ACTOR-other");

    world.actorId = "ACTOR-other";
  }

  /** Let another actor read the same aliases from another project. */
  function otherProjectReader(world: World) {
    anotherReader(world);

    world.projectId = "PROJECT-other";
  }

  /** Bring an actor whom every read check denies. */
  function deniedActor(world: World) {
    world.actorId = "ACTOR-other";
  }

  /** Give the session back to the owner in the project of the write. */
  function returnToOwner(world: World) {
    world.actorId = owner;

    world.projectId = projectId;
  }

  const strangers: readonly Stranger[] = [
    {
      name: "another reader of both aliases",
      arrive: anotherReader,
      entry: {
        project_id: projectId,
        target: "widgets",
        ...forbiddenEntry("write", "ACTOR-other"),
      },
    },
    {
      name: "a caller of another project",
      arrive: otherProjectReader,
      entry: {
        project_id: "PROJECT-other",
        target: "redacted",
        ...forbiddenEntry("write", "ACTOR-other"),
      },
    },
    {
      name: "a caller without any read access",
      arrive: deniedActor,
      entry: {
        project_id: projectId,
        target: "widgets",
        ...forbiddenEntry("write", "unresolved"),
      },
    },
  ];

  it.each<Stranger>(strangers)(
    "$name is refused alike with and without a stored operation",
    /** Only the audit entry shows who asked, and the owner still reads the receipt. */
    async function refuseStranger({ arrive, entry }) {
      const scene = sceneWith();

      const stored = await approve("stored");

      const unstored = await approve("unstored");

      const services = servicesFor(scene, stored);

      expectValue(await run(stored, services), observedBy(scene, stored));

      arrive(scene.world);

      expectValue(await run(stored, services), refusedAs("forbidden"));

      expectValue(await reconcile(stored, services), refusedAs("forbidden"));

      expectValue(await run(unstored, servicesFor(scene, unstored)), refusedAs("forbidden"));

      expectValue(await reconcile(unstored, servicesFor(scene, unstored)), refusedAs("forbidden"));

      expectValue(await callerTrail(stored), [entry, entry]);

      expectValue(await callerTrail(unstored), [entry, entry]);

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, stored)]);

      returnToOwner(scene.world);

      expectValue(await run(stored, services), observedBy(scene, stored));
    },
  );

  it.each<Stranger>(strangers)(
    "the mark audits what the checks confirm about $name",
    /** The session changes during the confirmation, and the owner sends the write later. */
    async function refuseStrangerAtMark({ arrive, entry }) {
      const scene = sceneWith();

      const command = await approve("first");

      /** Change the session while the repositories are confirmed. */
      function changeSession() {
        arrive(scene.world);
      }

      const changing = servicesFor(scene, command, {
        confirm: confirmingAfter(changeSession),
      });

      expectValue(await run(command, changing), refusedAs("forbidden"));

      expectValue(await callerTrail(command), [entry]);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await operations(), [rowOf(command, "recorded")]);

      returnToOwner(scene.world);

      expectValue(await run(command, servicesFor(scene, command)), observedBy(scene, command));
    },
  );

  it.each<Stranger>(strangers)(
    "the last check holds the request and audits $name",
    /** The confirmation of the mark and then the withheld outcome each leave an entry. */
    async function refuseStrangerBeforeRequest({ arrive, entry }) {
      const scene = sceneWith();

      const command = await approve("first");

      /** Change the session while the adapter prepares. */
      function changeSession() {
        arrive(scene.world);
      }

      const preparing = servicesFor(scene, command, {
        adapter: askingBefore(scene.host.comments, Effect.sync(changeSession)),
      });

      expectValue(await run(command, preparing), refusedAs("forbidden"));

      expectValue(await callerTrail(command), [
        entry,
        {
          ...entry,
          event: "result",
        },
      ]);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await operations(), [rowOf(command, "absent")]);

      returnToOwner(scene.world);

      expectValue(
        await reconcile(command, servicesFor(scene, command)),
        observedBy(scene, command),
      );
    },
  );

  /** Answer each listed alias as its actor, after the read check of the session. */
  function answeringAs(world: World, actors: ReadonlyMap<string, string>): HostServices["read"] {
    const read = readAccess(world);

    /** Check the alias, then name the actor listed for it. */
    function answer(saved: RepositoryBinding) {
      /** Replace the actor of the answer. */
      function rename(authority: ReadAuthority): ReadAuthority {
        return {
          ...authority,
          actorId: actors.get(saved.alias) ?? authority.actorId,
        };
      }

      return Effect.map(read(saved), rename);
    }

    return answer;
  }

  /** Name who answers for the source and who for the destination. */
  function actorsOf(source: string, destination: string) {
    return new Map([
      ["gadgets", source],
      ["widgets", destination],
    ]);
  }

  /** Describe two aliases whose answers name two actors. */
  type TwoAnswers = {
    /** Name the actors in the title. */
    readonly name: string;

    /** Name the actor of the first answer, which is the one of the source. */
    readonly first: string;

    /** Name the actor of the second answer. */
    readonly second: string;
  };

  it.each<TwoAnswers>([
    {
      name: "two strangers",
      first: "ACTOR-other",
      second: "ACTOR-third",
    },
    {
      name: "the owner and then a stranger",
      first: owner,
      second: "ACTOR-other",
    },
  ])(
    "answers of $name are audited under the first actor",
    /** The owner sends the same write once both answers name the owner. */
    async function auditFirstAnswer({ first, second }) {
      const scene = sceneWith();

      const command = await approve("first");

      const mixed = servicesFor(scene, command, {
        read: answeringAs(scene.world, actorsOf(first, second)),
      });

      expectValue(await run(command, mixed), refusedAs("forbidden"));

      expectValue(await trail(command), [forbiddenEntry("write", first)]);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await operations(), []);

      const owned = servicesFor(scene, command, {
        read: answeringAs(scene.world, actorsOf(owner, owner)),
      });

      expectValue(await run(command, owned), observedBy(scene, command));
    },
  );

  it(
    "another actor with read access is forbidden the owner's receipt",
    /** The command names the owner, but another session asks. */
    async function refuseOtherReader() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      scene.world.readers.add("ACTOR-other");

      scene.world.actorId = "ACTOR-other";

      expectValue(await run(command, services), refusedAs("forbidden"));

      expectValue(await reconcile(command, services), refusedAs("forbidden"));

      expectValue(await trail(command), [
        forbiddenEntry("write", "ACTOR-other"),
        forbiddenEntry("write", "ACTOR-other"),
      ]);

      scene.world.actorId = owner;

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it.each(["gadgets", "widgets"])(
    "the alias %s that leads to another repository forbids the receipt",
    /** The receipt returns once the alias leads back. */
    async function refuseRedirectedAlias(alias) {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      const original = leadOf(scene.world, alias);

      scene.world.leads.set(alias, {
        ...original,
        repositoryId: "900777",
      });

      expectValue(await run(command, services), refusedAs("forbidden"));

      expectValue(await reconcile(command, services), refusedAs("forbidden"));

      // An answer that does not match still shows who asked.
      expectValue(await trail(command), [
        forbiddenEntry("write", owner),
        forbiddenEntry("write", owner),
      ]);

      scene.world.leads.set(alias, original);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it.each<LostRead>(lostReads)(
    "read access to $name lost during the confirmation forbids the first send",
    /** The approval stays usable, so the write is sent once the access is back. */
    async function refuseFirstSend({ aliases, actor }) {
      const scene = sceneWith();

      const command = await approve("first");

      /** Withdraw the access while the repositories are confirmed. */
      function loseAccess() {
        loseReads(scene.world, aliases);
      }

      const losing = servicesFor(scene, command, {
        confirm: confirmingAfter(loseAccess),
      });

      expectValue(await run(command, losing), refusedAs("forbidden"));

      expectValue(scene.host.requests(), []);

      expectValue(scene.host.effects().length, 0);

      expectValue(await operations(), [rowOf(command, "recorded")]);

      expectValue(await trail(command), [forbiddenEntry("write", actor)]);

      restoreReads(scene.world, aliases);

      const services = servicesFor(scene, command);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it.each<OwnFailure>(ownFailures)(
    "read access lost in a confirmation that fails with $name is forbidden",
    /** The same failure with the access in place is the control. */
    async function forbidFailedConfirmation({ failure }) {
      const scene = sceneWith();

      const command = await approve("first");

      const failing = servicesFor(scene, command, {
        confirm: failingAfter(noAction, failure),
      });

      const inPlace = await run(command, failing);

      expectValue(inPlace, {
        failed: failure,
      });

      expectValue(await trail(command), [unconfirmedEntry]);

      /** Withdraw the access before the confirmation fails. */
      function loseAccess() {
        loseReads(scene.world, ["widgets"]);
      }

      const losing = servicesFor(scene, command, {
        confirm: failingAfter(loseAccess, failure),
      });

      const lost = await run(command, losing);

      expectValue(lost, refusedAs("forbidden"));

      expectValue(await trail(command), [unconfirmedEntry, forbiddenEntry("write", owner)]);

      expectValue(await operations(), [rowOf(command, "recorded")]);

      expectValue(trafficOf(scene), traffic(0, 0));
    },
  );

  it.each(["gadgets", "widgets"])(
    "read access to %s lost during the observation forbids a second send",
    /** The proven absence stays stored, and the write is sent once the access is back. */
    async function refuseRepeatedSend(alias) {
      const scene = sceneWith({
        finalAbsence: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      scene.host.loseNextRequest();

      expectValue(await run(command, services), uncertain);

      /** Withdraw the access while the host is observed. */
      function loseAccess() {
        scene.world.readable.delete(alias);
      }

      const losing = servicesFor(scene, command, {
        adapter: observingThen(scene.host.comments, Effect.sync(loseAccess)),
      });

      expectValue(await reconcile(command, losing), refusedAs("forbidden"));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(scene.host.effects().length, 0);

      expectValue(await operations(), [rowOf(command, "absent")]);

      scene.world.readable.add(alias);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1, 3]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** Fail a scenario whose call resolves although it has to reject. */
function rejectResolved(): never {
  throw Error("The call did not reject");
}

/** Print a rejection with all its causes and fields. */
function printRejection(rejection: unknown) {
  return inspect(rejection, {
    depth: null,
  });
}

/** Print the defect of a call, and fail if the call resolves. */
function printedRejection(call: Promise<unknown>) {
  return call.then(rejectResolved, printRejection);
}

/** Only decoded values of the caller and the host decide about a write. */
function verifyUntrustedValues({ approve, run, reconcile, operations, trail }: Client) {
  /** List the ways in which an effect of a host fails to decode. */
  const invalidEffects: readonly [string, object][] = [
    [
      "an effect ID outside its form",
      {
        effectId: "effect#1",
      },
    ],
    [
      "an undeclared field",
      {
        body: "private-comment-marker",
      },
    ],
  ];

  it.each(invalidEffects)(
    "a reply with %s is uncertain and stores no receipt",
    /** A later observation of the real effect attributes it. */
    async function rejectInvalidReply(_name, change) {
      const scene = sceneWith({
        storesOperation: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const invalid = servicesFor(scene, command, {
        adapter: replyingWith(scene.host.comments, change),
      });

      expectValue(await run(command, invalid), uncertain);

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it.each(invalidEffects)(
    "an observation with %s is uncertain and sends nothing",
    /** The idempotent host would allow a repeat after a readable answer. */
    async function rejectInvalidObservation(_name, change) {
      const scene = sceneWith({
        idempotencyMs: minute,
      });

      const command = await approve("first", refWrite);

      const services = servicesFor(scene, command);

      scene.host.loseNextReply();

      expectValue(await run(command, services), uncertain);

      const invalid = servicesFor(scene, command, {
        adapter: observingWith(services.adapter, change),
      });

      expectValue(await reconcile(command, invalid), uncertain);

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "an undecoded intent rejects without an audit entry or a row",
    /** Free text never reaches the database. The proper command passes afterwards. */
    async function refuseUndecodedIntent() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const undecoded = {
        ...command,
        intent: {
          ...command.intent,
          action: "free text",
        },
      };

      const printedRun = await printedRejection(run(undecoded, services));

      const printedReconcile = await printedRejection(reconcile(undecoded, services));

      expectUnprinted([printedRun, printedReconcile], undecoded.intent.action);

      expectValue(await trail(command), []);

      expectValue(await operations(), []);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a payload that changes during the confirmation is sent as approved",
    /** The host receives the bytes whose digest the intent names. */
    async function sendApprovedBytes() {
      const scene = sceneWith();

      const command = await approve("first");

      /** Overwrite the array of the caller in place. */
      function overwritePayload() {
        command.payload.fill(0);
      }

      const services = servicesFor(scene, command, {
        confirm: confirmingAfter(overwritePayload),
      });

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(digestsOf(scene, command), [command.intent.payloadDigest]);

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "terms that change during the confirmation leave the call as approved",
    /** The call works on its own copy of the terms of the approval. */
    async function keepApprovedTerms() {
      const scene = sceneWith();

      const command = await approve("first");

      const scope = {
        ...command.scope,
      };

      const held: HostCommand = {
        ...command,
        scope,
      };

      /** Overwrite the request in the terms of the caller in place. */
      function replaceRequest() {
        Object.assign(scope, {
          requestId: "private scope text",
        });
      }

      // The trusted facts come from the untouched command.
      const services = servicesFor(scene, command, {
        confirm: confirmingAfter(replaceRequest),
      });

      expectValue(await run(held, services), observedBy(scene, command));

      expectValue(scope.requestId, "private scope text");

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** Recovery resolves an attributable effect and repeats only what is safe. */
function verifyRecovery({ approve, run, reconcile, operations, elapse }: Client) {
  /** Let the lifetime of the operation ID end. */
  async function endLifetime(scene: Scene) {
    await elapse(scene, 2 * minute);
  }

  /** Age a lost request on an idempotent host. */
  type AgedRequest = Ending & {
    /** Name the age. */
    readonly name: string;

    /** Let these milliseconds pass after the first request. */
    readonly ageMs: number;

    /** List all attempts after reconciliation. */
    readonly attempts: readonly number[];

    /** Count all effects. */
    readonly effects: number;
  };

  it.each<AgedRequest>([
    {
      name: "10 seconds",
      ageMs: 10_000,
      answer: observedBy,
      stored: observedRow,
      attempts: [1, 2],
      effects: 1,
    },
    {
      name: "one preparation limit before the end of the lifetime",
      ageMs: minute - prepareWithinMs,
      answer: answeredUncertain,
      stored: dispatchedRow,
      attempts: [1],
      effects: 0,
    },
  ])(
    "the preparation limit shortens the lifetime for a request lost $name ago",
    /** A prepared repeat can leave late, so that whole time must remain in the lifetime. */
    async function reserveThePreparation({ ageMs, answer, stored, attempts, effects }) {
      const scene = sceneWith({
        idempotencyMs: minute,
      });

      const command = await approve("first", refWrite);

      const services = servicesFor(scene, command);

      await loseTheRequest(scene);

      expectValue(await run(command, services), uncertain);

      await elapse(scene, ageMs);

      const recovered = await reconcile(command, services);

      expectValue(scene.host.requests(), requestsOf(command, attempts));

      expectValue(recovered, answer(scene, command));

      expectValue(scene.host.effects().length, effects);

      expectValue(await operations(), [stored(scene, command)]);
    },
  );

  /** Combine a host, a fault and the expected recovery. */
  type Recovery = {
    /** Name the case. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** Choose what the host guarantees. */
    readonly guarantees: Guarantees;

    /** Queue the fault of the first request. */
    readonly fault: (scene: Scene) => Promise<LateArrival>;

    /** Change the world before reconciliation. */
    readonly meanwhile: (scene: Scene, command: HostCommand) => Promise<void>;

    /** Name the result of reconciliation. */
    readonly result:
      /** The effect is attributed. */
      | "observed"
      /** The outcome stays open. */
      | "uncertain";

    /** List the attempts of all requests. */
    readonly attempts: readonly number[];

    /** Count all effects. */
    readonly effects: number;
  };

  /** Describe the answer of one result. */
  function answerFor(result: Recovery["result"], scene: Scene, command: HostCommand) {
    return result === "observed" ? observedBy(scene, command) : uncertain;
  }

  /** Describe the row of one result. */
  function rowFor(result: Recovery["result"], scene: Scene, command: HostCommand) {
    return result === "observed" ? observedRow(scene, command) : rowOf(command, "dispatched");
  }

  it.each<Recovery>([
    {
      name: "comment, stores the ID, reply lost",
      write: commentWrite,
      guarantees: {
        storesOperation: true,
      },
      fault: loseTheReply,
      meanwhile: nothingHappens,
      result: "observed",
      attempts: [1],
      effects: 1,
    },
    {
      name: "comment, stores no ID, reply lost",
      write: commentWrite,
      guarantees: {},
      fault: loseTheReply,
      meanwhile: nothingHappens,
      result: "uncertain",
      attempts: [1],
      effects: 1,
    },
    {
      name: "comment, request lost",
      write: commentWrite,
      guarantees: {},
      fault: loseTheRequest,
      meanwhile: nothingHappens,
      result: "uncertain",
      attempts: [1],
      effects: 0,
    },
    {
      name: "comment, final absence, request lost",
      write: commentWrite,
      guarantees: {
        finalAbsence: true,
      },
      fault: loseTheRequest,
      meanwhile: nothingHappens,
      result: "observed",
      attempts: [1, 3],
      effects: 1,
    },
    {
      name: "comment, final absence, request late",
      write: commentWrite,
      guarantees: {
        finalAbsence: true,
      },
      fault: delayTheRequest,
      meanwhile: nothingHappens,
      result: "observed",
      attempts: [1, 3],
      effects: 1,
    },
    {
      name: "comment, no guarantee, request late",
      write: commentWrite,
      guarantees: {},
      fault: delayTheRequest,
      meanwhile: nothingHappens,
      result: "uncertain",
      attempts: [1],
      effects: 1,
    },
    {
      name: "ref, idempotent, reply lost",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: loseTheReply,
      meanwhile: nothingHappens,
      result: "observed",
      attempts: [1],
      effects: 1,
    },
    {
      name: "ref, idempotent, request late",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: delayTheRequest,
      meanwhile: nothingHappens,
      result: "observed",
      attempts: [1, 2],
      effects: 1,
    },
    {
      name: "ref, idempotent, request lost, lifetime over",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: loseTheRequest,
      meanwhile: endLifetime,
      result: "uncertain",
      attempts: [1],
      effects: 0,
    },
    {
      name: "ref, not idempotent, reply lost, ref moved back",
      write: refWrite,
      guarantees: {},
      fault: loseTheReply,
      meanwhile: moveRefBack,
      result: "uncertain",
      attempts: [1],
      effects: 1,
    },
    {
      name: "ref, idempotent, request lost, repeat refused",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: loseTheRequest,
      meanwhile: moveRefElsewhere,
      result: "uncertain",
      attempts: [1, 2],
      effects: 0,
    },
  ])(
    "$name: reconciliation is $result",
    /** The ledger shows every request with the grant and at most one effect. */
    async function recoverFromFault(recovery) {
      const scene = sceneWith(recovery.guarantees);

      const command = await approve("first", recovery.write);

      const services = servicesFor(scene, command);

      const arriveLate = await recovery.fault(scene);

      expectValue(await run(command, services), uncertain);

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      await recovery.meanwhile(scene, command);

      const recovered = await reconcile(command, services);

      await arriveLate();

      expectValue(recovered, answerFor(recovery.result, scene, command));

      expectValue(scene.host.requests(), requestsOf(command, recovery.attempts));

      expectValue(scene.host.effects().length, recovery.effects);

      expectValue(await operations(), [rowFor(recovery.result, scene, command)]);
    },
  );

  it(
    "a lookalike with the same account and content is never attributed",
    /** Only the effect that carries the operation ID belongs to the command. */
    async function distinguishLookalike() {
      const scene = sceneWith({
        storesOperation: true,
      });

      const dropped = await approve("dropped");

      const delivered = await approve("delivered");

      scene.host.loseNextRequest();

      expectValue(await run(dropped, servicesFor(scene, dropped)), uncertain);

      scene.host.addLookalike(dropped.intent, dropped.payload, destination.principalId);

      expectValue(await reconcile(dropped, servicesFor(scene, dropped)), uncertain);

      scene.host.loseNextReply();

      expectValue(await run(delivered, servicesFor(scene, delivered)), uncertain);

      scene.host.addLookalike(delivered.intent, delivered.payload, destination.principalId);

      expectValue(
        await reconcile(delivered, servicesFor(scene, delivered)),
        observedBy(scene, delivered),
      );

      expectValue(trafficOf(scene), traffic(2, 3));

      expectValue(await operations(), [
        observedRow(scene, delivered),
        rowOf(dropped, "dispatched"),
      ]);
    },
  );

  it(
    "a request refused by the host is absent, and only reconciliation sends it again",
    /** After the ref is back the reconcile moves it once. */
    async function resendAfterRefusal() {
      const scene = sceneWith();

      const command = await approve("first", refWrite);

      const services = servicesFor(scene, command);

      await moveRefElsewhere(scene, command);

      expectValue(await run(command, services), absent);

      expectValue(await run(command, services), absent);

      expectValue(trafficOf(scene), traffic(1, 0));

      expectValue(await operations(), [rowOf(command, "absent")]);

      await moveRefBack(scene, command);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(2, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it.each<[string, Partial<HostEvidence>]>([
    [
      "principal",
      {
        principalId: "900999",
      },
    ],
    [
      "repository",
      {
        repositoryId: "900998",
      },
    ],
    [
      "locator",
      {
        locator: "changes/8/comments",
      },
    ],
    [
      "content",
      {
        payloadDigest: "0".repeat(64),
      },
    ],
    [
      "operation ID",
      {
        operationId: "OP-foreign",
      },
    ],
  ])(
    "a reply with another %s leaves the outcome uncertain",
    /** An unchanged reply is attributed first. */
    async function rejectForeignReply(_name, change) {
      const scene = sceneWith();

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      const command = await approve("foreign");

      const services = servicesFor(scene, command, {
        adapter: replyingWith(scene.host.comments, change),
      });

      expectValue(await run(command, services), uncertain);

      expectValue(trafficOf(scene), traffic(2, 2));

      expectValue(await operations(), [observedRow(scene, control), rowOf(command, "dispatched")]);
    },
  );

  /** Select a host that would allow a repeat after an answer. */
  type Repeatable = {
    /** Name the host. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** Choose what the host guarantees. */
    readonly guarantees: Guarantees;
  };

  it.each<Repeatable>([
    {
      name: "final absence",
      write: commentWrite,
      guarantees: {
        finalAbsence: true,
      },
    },
    {
      name: "idempotency",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
    },
  ])(
    "an unanswered observation on a host with $name sends nothing",
    /** Once the host answers again, the same command is sent and observed. */
    async function waitForObservation({ write, guarantees }) {
      const scene = sceneWith(guarantees);

      const command = await approve("first", write);

      const services = servicesFor(scene, command);

      scene.host.loseNextRequest();

      expectValue(await run(command, services), uncertain);

      const blind = servicesFor(scene, command, {
        adapter: unobservable(services.adapter),
      });

      expectValue(await reconcile(command, blind), uncertain);

      expectValue(trafficOf(scene), traffic(1, 0));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(2, 1));
    },
  );
}

/** Evidence that claims the operation without proving it never leads to another request. */
function verifyContestedEvidence({ approve, run, reconcile, operations, storedRows }: Client) {
  /** Show the real effect in a way that contests its attribution. */
  type Contest = {
    /** Name the evidence. */
    readonly name: string;

    /** Change what the adapter observes. */
    readonly contest: (adapter: HostAdapter) => HostAdapter;
  };

  it.each<Contest>([
    {
      name: "two effects with the operation ID",
      contest: observingTwice,
    },
    {
      name: "one effect with another payload digest",
      contest: observingOtherContent,
    },
    {
      name: "one effect with another account",
      contest: observingOtherAccount,
    },
  ])(
    "$name: reconciliation is uncertain and repeats nothing",
    /** The idempotent host would answer a repeat, and the true observation settles the write. */
    async function stopContestedRepeat({ contest }) {
      const scene = sceneWith({
        idempotencyMs: minute,
      });

      const command = await approve("first", refWrite);

      const services = servicesFor(scene, command);

      scene.host.loseNextReply();

      expectValue(await run(command, services), uncertain);

      const before = await storedRows();

      const contested = servicesFor(scene, command, {
        adapter: contest(services.adapter),
      });

      expectValue(await reconcile(command, contested), uncertain);

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await storedRows(), before);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** A repeated request needs repositories that are confirmed again after the observation. */
function verifyRepeatConfirmation({ approve, run, reconcile, operations, trail }: Client) {
  it.each(["gadgets", "widgets"])(
    "a confirmation of %s refused during the observation forbids a second send",
    /** The request stays open, and it is sent once the confirmation succeeds again. */
    async function stopUnconfirmedRepeat(alias) {
      const scene = sceneWith({
        idempotencyMs: minute,
      });

      const command = await approve("first", refWrite);

      const refused = new Set<string>();

      const refusal = new RepositoryDenied({
        reason: "repository",
      });

      const services = servicesFor(scene, command, {
        confirm: refusingListed(refused, refusal),
      });

      scene.host.loseNextRequest();

      expectValue(await run(command, services), uncertain);

      /** Start to refuse the repository while the host is observed. */
      function startRefusing() {
        refused.add(alias);
      }

      const losing: HostServices = {
        ...services,
        adapter: observingThen(services.adapter, Effect.sync(startRefusing)),
      };

      expectValue(await reconcile(command, losing), {
        failed: refusal,
      });

      expectValue(scene.host.requests(), requestsOf(command, [1]));

      expectValue(scene.host.effects().length, 0);

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await trail(command), [unconfirmedEntry]);

      refused.delete(alias);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(scene.host.requests(), requestsOf(command, [1, 2]));

      expectValue(scene.host.effects().length, 1);

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  /** Pair one kind of reconciliation with the calls that it makes. */
  type Confirmations = {
    /** Name the reconciliation. */
    readonly name: string;

    /** Queue the fault of the first request. */
    readonly fault: (scene: Scene) => Promise<LateArrival>;

    /** Change what the reconciliation observes. */
    readonly observing: (adapter: HostAdapter) => HostAdapter;

    /** Describe the answer of the reconciliation. */
    readonly answer: Ending["answer"];

    /** List the confirmed aliases, the observation and the request of it in order. */
    readonly calls: readonly string[];
  };

  /** Keep the observation as the host gives it. */
  function unchanged(adapter: HostAdapter) {
    return adapter;
  }

  it.each<Confirmations>([
    {
      name: "a reconciliation that sends confirms both repositories twice",
      fault: loseTheRequest,
      observing: unchanged,
      answer: observedBy,
      calls: ["gadgets", "widgets", "observation", "gadgets", "widgets", "request"],
    },
    {
      name: "a reconciliation that attributes the effect confirms both repositories once",
      fault: loseTheReply,
      observing: unchanged,
      answer: observedBy,
      calls: ["gadgets", "widgets", "observation"],
    },
    {
      name: "a reconciliation with contested evidence confirms both repositories once",
      fault: loseTheReply,
      observing: observingOtherContent,
      answer: answeredUncertain,
      calls: ["gadgets", "widgets", "observation"],
    },
  ])(
    "$name",
    /** The first run confirms both once before its request. */
    async function countConfirmations({ fault, observing, answer, calls }) {
      const scene = sceneWith({
        idempotencyMs: minute,
      });

      const command = await approve("first", refWrite);

      const log: string[] = [];

      const services = servicesFor(scene, command, {
        confirm: recordingConfirmations(log),
      });

      const recorded: HostServices = {
        ...services,
        adapter: recordingCalls(services.adapter, log),
      };

      await fault(scene);

      expectValue(await run(command, recorded), uncertain);

      expectValue(log.splice(0), ["gadgets", "widgets", "request"]);

      const reconciling: HostServices = {
        ...services,
        adapter: recordingCalls(observing(services.adapter), log),
      };

      const recovered = await reconcile(command, reconciling);

      expectValue(recovered, answer(scene, command));

      expectValue(log, calls);
    },
  );
}

it(
  "a lower observation of the controlled host reopens no attempt",
  /** The host refuses every attempt up to the highest observed one, and accepts a later one. */
  async function keepAttemptsClosed() {
    const { host } = sceneWith({
      finalAbsence: true,
    });

    const intent = intentFor("first", commentWrite);

    const payload = bytesOf(commentWrite.content);

    /** Identify one attempt of the same operation. */
    function numbered(attempt: number): HostAttempt {
      return {
        intent,
        operationId: "OP-1",
        attempt,
      };
    }

    /** Ask the comment adapter what it shows up to one attempt. */
    function observe(attempt: number) {
      return Effect.runPromise(host.comments.observe(numbered(attempt)));
    }

    /** Send one attempt through the comment adapter. */
    function send(attempt: number) {
      const allowed = Effect.succeed(true);

      const call = host.comments.dispatch(numbered(attempt), payload, allowed, keepNothing);

      return Effect.runPromise(call);
    }

    expectValue(await observe(3), "absent");

    expectValue(await observe(1), "absent");

    expectValue(await send(3), "refused");

    expectValue(host.effects().length, 0);

    expectValue(await send(5), {
      operationId: "OP-1",
      effectId: "effect-1",
      principalId: destination.principalId,
      repositoryId: destination.repositoryId,
      locator: commentWrite.locator,
      revision: null,
      payloadDigest: intent.payloadDigest,
    });

    expectValue(host.effects().length, 1);
  },
);

postgresSuite(
  "host operations",
  /** Run each group against the real store and the controlled host. */
  function verifyHostOperations(fixture) {
    const client = clientFor(fixture);

    beforeEach(client.installSchema);

    verifyRecord(client);

    verifyTwoClients(client);

    verifyLostStore(client, fixture);

    verifyAuthority(client);

    verifyRepeatedTerms(client);

    verifyRecovery(client);

    verifyPausedSenders(client);

    verifyPreparingSenders(client);

    verifyWritePreparation(client);

    verifyReadIdentity(client);

    verifyUntrustedValues(client);

    verifyContestedEvidence(client);

    verifyRepeatConfirmation(client);
  },
);
