import { Cause, Effect, Queue, Result, Schema as S, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import type { Failure, TriggerRefresh, TriggerState } from "./api/operations.ts";
import { Start, TriggerReport } from "./api/operations.ts";
import { Key } from "./core/guided.ts";
import { ReferenceRejected } from "./core/repository.ts";
import type { SessionAccess, TriggerAccess, TriggerSite } from "./local-access.ts";
import {
  drainInbox,
  evaluateObject,
  type StartCommand,
  type TriggerInbox,
  type TriggerOutcome,
  type TriggerSession,
  type TriggerStore,
  TriggerUnavailable,
} from "./orchestration/trigger.ts";
import type { EventKind, Subscription } from "./policies/subscription.ts";
import type { Registration } from "./runtime/adapters.ts";
import type { RepositoryProvider } from "./runtime/repository-host.ts";
import { readFacts } from "./runtime/trigger-facts.ts";
import type { StoreStep } from "./state/host-receipts.ts";
import {
  type InboxAccess,
  type InboxRow,
  type InboxView,
  readInbox,
  settleEntry,
} from "./state/postgres-inbox.ts";
import {
  type ChangeKey,
  claimStart,
  linkedChanges,
  linkedRuns,
  nextRead,
  readDecisions,
  readEvidence,
  recordDecision,
  recordEvidence,
  type RepositoryKey,
  type RunExecution,
  runExecutions,
  settleClaim,
  type StoredDecision,
  type StoredEvidence,
} from "./state/postgres-triggers.ts";

/** Describe one configured repository as the flow knows it. */
type Site = TriggerSession["sites"][number];

/** Name the result of one submitted start. */
type SubmitAnswer = Effect.Success<ReturnType<TriggerSession["submit"]>>;

/** Ask a host for the present facts of one object. */
type FactsQuery = Parameters<TriggerSession["readFacts"]>[0];

/** Show one recorded decision to a client. */
type ShownDecision = (typeof TriggerState.Type)["decisions"][number];

/** Show the last evidence of one run to a client. */
type ShownEvidence = (typeof TriggerState.Type)["evidence"][number];

/** Receive a refused command. Only the category of the refusal matters here. */
type Refusal = {
  /** Name the category of the refusal. */
  readonly _tag: string;
};

/** Submit a start with the checks, the audit and the receipt of an ordinary client. */
export type SubmitCommand = (
  access: SessionAccess,
  input: typeof Start.Type,
) => Effect.Effect<unknown, Refusal, SqlClient.SqlClient>;

/** Hold everything that the triggers of one session work with. */
type Connection = {
  /** Supply the session with its live permission checks. */
  readonly access: SessionAccess;

  /** Supply the rules, the repositories and the subscriptions of the session. */
  readonly triggers: TriggerAccess;

  /** Supply the connection of the store and the inbox. */
  readonly sql: SqlClient.SqlClient;

  /** Submit the start of a run. */
  readonly submit: SubmitCommand;
};

/** Pair a subscription with the access to its repository. */
type Source = {
  /** Supply the subscription whose entries are read and settled. */
  readonly subscription: Subscription;

  /** Supply what proves the permission to read them. */
  readonly access: InboxAccess;
};

/** Pair an accepted entry with the subscription that received it. */
type Arrival = {
  /** Receive the entry. */
  readonly row: InboxRow;

  /** Receive its subscription. */
  readonly source: Source;
};

/** Control the worker that empties the inbox of a session. */
export type TriggerWorker = {
  /** Ask for one more drain. Calls before its begin join, and a call after the end does nothing. */
  readonly wake: () => void;
};

/** Limit the decisions that a client sees. */
const mostDecisions = 100;

/** Answer that nothing with this name exists for the caller. */
const missing: Failure = {
  _tag: "Missing",
};

/** Answer that nothing is known now, without the cause. */
const unavailable: Failure = {
  _tag: "Unavailable",
};

/** Report that the run of a start exists. */
const confirmed: SubmitAnswer = "started";

/** Report that nothing confirms a start. */
const unconfirmed: SubmitAnswer = "unavailable";

/** Name the events that ask to judge an issue. */
const issueKinds: ReadonlySet<EventKind> = new Set(["issue"]);

/** Name the events that ask to judge a change. */
const changeKinds: ReadonlySet<EventKind> = new Set(["change", "push", "ci"]);

/** Reject a saved command with a field that an ordinary start does not have. */
const decodeStart = S.decodeUnknownEffect(Start, {
  onExcessProperty: "error",
});

/** Check the coordinates of a stored execution before a permission check receives them. */
const decodeKey = S.decodeUnknownResult(Key);

/** Check a report, because the store supplies the run IDs as plain text. */
const decodeReport = S.decodeUnknownEffect(TriggerReport);

/** Hide why the store or the inbox gave no answer from the flow. */
function hideCause() {
  return new TriggerUnavailable();
}

/** Hide why an operation gave no answer from the client. */
function serviceFailure() {
  return unavailable;
}

/** Run one step over a connection and keep nothing of its failure. */
function runHidden<A, E>(
  sql: SqlClient.SqlClient,
  step: Effect.Effect<A, E, SqlClient.SqlClient>,
): Effect.Effect<A, TriggerUnavailable> {
  return step.pipe(Effect.mapError(hideCause), Effect.provideService(SqlClient.SqlClient, sql));
}

/** Give every function of the durable store one connection. */
function connectStore(sql: SqlClient.SqlClient): TriggerStore {
  /** Bind one function to the connection. */
  function bind<Input extends readonly unknown[], A>(step: (...input: Input) => StoreStep<A>) {
    /** Run the bound function in a transaction of its own. */
    return function runStep(...input: Input) {
      return runHidden(sql, step(...input));
    };
  }

  return {
    claimStart: bind(claimStart),
    settleClaim: bind(settleClaim),
    nextRead: bind(nextRead),
    recordEvidence: bind(recordEvidence),
    readEvidence: bind(readEvidence),
    linkedRuns: bind(linkedRuns),
    linkedChanges: bind(linkedChanges),
    recordDecision: bind(recordDecision),
    readDecisions: bind(readDecisions),
    runExecutions: bind(runExecutions),
  };
}

/** Take the run of one execution. */
function runOfExecution({ runId }: RunExecution) {
  return runId;
}

/** Keep the runs whose every execution the caller may see, in their order. */
const visibleRuns = Effect.fn(function* (
  access: SessionAccess,
  store: TriggerStore,
  runIds: readonly string[],
) {
  const { projectId } = access.session;

  /** Detect a hidden execution. One without valid coordinates cannot be checked, so it is hidden. */
  function isHidden({ runId, executionId }: RunExecution) {
    const key = decodeKey({
      projectId,
      runId,
      executionId,
    });

    return Result.isFailure(key) || !access.canSeeRun(key.success);
  }

  const executions = yield* store.runExecutions(projectId, runIds);

  const hidden = new Set(executions.filter(isHidden).map(runOfExecution));

  /** Detect a run without a hidden execution. */
  function isVisible(runId: string) {
    return !hidden.has(runId);
  }

  return runIds.filter(isVisible);
});

/** Connect the store of one session, which never links a change to a hidden run. */
function storeOf(access: SessionAccess, sql: SqlClient.SqlClient): TriggerStore {
  const store = connectStore(sql);

  /** Leave out the runs that the caller may not see. */
  function keepVisible(runIds: readonly string[]) {
    return visibleRuns(access, store, runIds);
  }

  /** Find the visible runs that published a change. */
  function visibleLinkedRuns(projectId: string, change: ChangeKey) {
    return store.linkedRuns(projectId, change).pipe(Effect.flatMap(keepVisible));
  }

  return {
    ...store,
    linkedRuns: visibleLinkedRuns,
  };
}

/** Find the adapter that the host uses for the alias of a repository. */
function adapterOf({ destination, host }: TriggerSite) {
  const instance = host.directory.mappings.get(destination.alias)?.instance;

  /** Match the registration of the installation. */
  function servesInstance({ adapter }: Registration<RepositoryProvider>) {
    return adapter === instance;
  }

  return [...host.registry.entries.values()].find(servesInstance)?.implementation;
}

/** Name the provider in the vocabulary of the rules, or return nothing for another provider. */
function providerOf({ name }: RepositoryProvider) {
  const isKnown = name === "github" || name === "gitlab";

  return isKnown ? name : undefined;
}

/** Say whether the reads of a host are proven, by the live host or by the test that controls it. */
function readerOf(
  { controlled }: TriggerSite,
  { verification }: RepositoryProvider,
): Site["reader"] {
  const isProven = controlled === true || verification === "live";

  return isProven ? "proven" : "unproven";
}

/** Describe one repository for the flow. No rule can name one without a known provider. */
function describeSite(site: TriggerSite): readonly Site[] {
  const adapter = adapterOf(site);

  const provider = adapter && providerOf(adapter);

  const isUnknown = adapter === undefined || provider === undefined;

  if (isUnknown) {
    return [];
  }

  const { alias, apiRoot, repositoryId } = site.destination;

  return [
    {
      alias,
      provider,
      apiRoot,
      repositoryId,
      reader: readerOf(site, adapter),
    },
  ];
}

/** Find the repository by its installation and ID, since two hosts can assign the same ID. */
function siteAt(sites: readonly Site[], { apiRoot, repositoryId }: RepositoryKey) {
  /** Match both parts of the identity. */
  function isAt(site: Site) {
    return site.apiRoot === apiRoot && site.repositoryId === repositoryId;
  }

  return sites.find(isAt);
}

/** Find the configured repository by the alias that a rule uses. */
function siteNamed({ sites }: TriggerAccess, alias: string) {
  /** Match the alias. */
  function isNamed({ destination }: TriggerSite) {
    return destination.alias === alias;
  }

  return sites.find(isNamed);
}

/** Read facts through the host of the named repository under the present access facts. */
function factsReader(
  { session }: SessionAccess,
  triggers: TriggerAccess,
): TriggerSession["readFacts"] {
  const { actorId, projectId } = session;

  const { stage } = triggers;

  /** Read one object with GET requests only. */
  return function readObject(request: FactsQuery) {
    const site = siteNamed(triggers, request.alias);

    if (site === undefined) {
      return Effect.fail(
        new ReferenceRejected({
          reason: "Unregistered",
        }),
      );
    }

    const { host, facts } = site;

    return readFacts(host, {
      ...request,
      caller: {
        actorId,
        projectId,
        facts,
      },
      stage,
    });
  };
}

/** Complete a saved command to an ordinary start. No saved field can replace a fixed one. */
function startInput(command: StartCommand) {
  return {
    ...command,
    _tag: "StartExecution",
    schemaVersion: 1,

    // The start creates the execution, so no version of it exists before.
    expectedVersion: 0,
  };
}

/** Translate the refusal of a command. Any other failure can still have created the run. */
function refusalOf({ _tag }: Refusal): SubmitAnswer {
  if (_tag === "Denied") {
    return "denied";
  }

  return _tag === "Conflict" ? "conflict" : unconfirmed;
}

/** Submit a saved command as an ordinary start of the session. */
const submitSaved = Effect.fn(function* (
  access: SessionAccess,
  submit: SubmitCommand,
  command: StartCommand,
) {
  const start = yield* Effect.result(decodeStart(startInput(command)));

  if (Result.isFailure(start)) {
    return unconfirmed;
  }

  const receipt = yield* Effect.result(submit(access, start.success));

  return Result.isFailure(receipt) ? refusalOf(receipt.failure) : confirmed;
});

/** Build everything that the flow trusts from one connected session. */
function sessionOf({ access, triggers, sql, submit }: Connection): TriggerSession {
  const { projectId, actorId } = access.session;

  /** Submit one saved command over the connection of the session. */
  function submitCommand(command: StartCommand) {
    return submitSaved(access, submit, command).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  }

  return {
    projectId,
    actorId,
    rules: Effect.sync(triggers.rules),
    sites: triggers.sites.flatMap(describeSite),
    readFacts: factsReader(access, triggers),
    submit: submitCommand,
    store: storeOf(access, sql),
  };
}

/** List the subscriptions of the configured repositories. Entries of any other one stay open. */
function sourcesOf({ access, triggers }: Connection, sites: readonly Site[]): readonly Source[] {
  const { projectId, actorId } = access.session;

  /** Pair one subscription with its access, or leave it out. */
  function sourceOf(subscription: Subscription): readonly Source[] {
    const site = siteAt(sites, subscription);

    const configured = site && siteNamed(triggers, site.alias);

    const isServed = configured !== undefined && subscription.projectId === projectId;

    if (!isServed) {
      return [];
    }

    const { alias, apiRoot, repositoryId } = configured.destination;

    return [
      {
        subscription,
        access: {
          actorId,
          mapping: {
            alias,
            binding: {
              apiRoot,
              repositoryId,
            },
          },
          facts: configured.facts,
        },
      },
    ];
  }

  return triggers.subscriptions().flatMap(sourceOf);
}

/** Detect an entry that the flow may handle. A quarantined one waits for a person. */
function isAccepted({ state }: InboxRow) {
  return state === "accepted";
}

/** Show no entry of an inbox that the actor may not read now. */
function showNone(): Effect.Effect<readonly Arrival[]> {
  return Effect.succeed([]);
}

/** Read the accepted entries of one subscription. A refused access leaves them open. */
function readArrivals(source: Source) {
  /** Pair one entry with its subscription. */
  function arrivalOf(row: InboxRow): Arrival {
    return {
      row,
      source,
    };
  }

  /** Keep the entries that wait to be handled. */
  function acceptedArrivals({ entries }: InboxView): readonly Arrival[] {
    return entries.filter(isAccepted).map(arrivalOf);
  }

  // Another subscription can still be readable, so a refusal must not end the drain.
  return readInbox(source.subscription, source.access).pipe(
    Effect.map(acceptedArrivals),
    Effect.catchTag("AccessDenied", showNone),
  );
}

/** Order two entries by their arrival. */
function byArrival(first: Arrival, second: Arrival) {
  return first.row.receivedAt - second.row.receivedAt;
}

/** Describe one entry for the flow. The subscription names its repository. */
function openEntry({ row, source }: Arrival) {
  const { id, kind, object } = row;

  const { apiRoot, repositoryId } = source.subscription;

  return {
    id,
    kind,
    apiRoot,
    repositoryId,
    object,
  };
}

/** Join the inboxes of a session for one drain. */
function inboxOf(connection: Connection, sites: readonly Site[]): TriggerInbox {
  const { sql } = connection;

  /** Remember the subscription of each entry, because only that one can settle it. */
  const sources = new Map<string, Source>();

  const readEntries = Effect.gen(
    /** Read every subscription, then put the entries into one order. */
    function* readAll() {
      const arrivals = yield* Effect.forEach(sourcesOf(connection, sites), readArrivals);

      const ordered = arrivals.flat().toSorted(byArrival);

      for (const { row, source } of ordered) {
        sources.set(row.id, source);
      }

      return ordered.map(openEntry);
    },
  );

  /** Mark one entry as handled. An entry that somebody else handled needs nothing. */
  function settle(id: string): Effect.Effect<void, TriggerUnavailable> {
    const source = sources.get(id);

    if (source === undefined) {
      return Effect.fail(hideCause());
    }

    return runHidden(sql, settleEntry(source.subscription, id, source.access)).pipe(Effect.asVoid);
  }

  return {
    entries: runHidden(sql, readEntries),
    settle,
  };
}

/** Connect the triggers of a session, or return nothing for a session without any. */
const connect = Effect.fn(function* (access: SessionAccess, submit: SubmitCommand) {
  const { triggers } = access.session;

  if (triggers === undefined) {
    return undefined;
  }

  const connection: Connection = {
    access,
    triggers,
    sql: yield* SqlClient.SqlClient,
    submit,
  };

  return connection;
});

/** Name the events that a delivery about this object could have reported. */
function kindsOf(object: string) {
  return object.startsWith("issue/") ? issueKinds : changeKinds;
}

/** List the runs that an outcome started or refreshed. */
function runsOfOutcome(outcome: TriggerOutcome): readonly string[] {
  if (outcome._tag === "start") {
    return [outcome.runId];
  }

  return outcome._tag === "refresh" ? outcome.runIds : [];
}

/** Detect an outcome of this call that started a run or recorded something new. */
function hasChanged(outcome: TriggerOutcome) {
  if (outcome._tag === "start") {
    return !outcome.repeated;
  }

  return outcome._tag === "refresh" && outcome.changed;
}

/** Take the reason of an outcome. One with an effect has none. */
function reasonOf(outcome: TriggerOutcome) {
  return "reason" in outcome ? outcome.reason : null;
}

/** Report what the rules did, without the runs that the caller may not see. */
const reportOf = Effect.fn(function* (
  access: SessionAccess,
  store: TriggerStore,
  outcomes: readonly TriggerOutcome[],
) {
  const visible = new Set(yield* visibleRuns(access, store, outcomes.flatMap(runsOfOutcome)));

  /** Detect a run that the caller may see. */
  function isVisible(runId: string) {
    return visible.has(runId);
  }

  /** Describe one outcome. The request already names its object. */
  function showOutcome(outcome: TriggerOutcome) {
    return {
      ruleId: outcome.ruleId,
      result: outcome._tag,
      reason: reasonOf(outcome),
      runIds: runsOfOutcome(outcome).filter(isVisible),
      changed: hasChanged(outcome),
    };
  }

  return yield* decodeReport({
    outcomes: outcomes.map(showOutcome),
  });
});

/**
 * Judge one object now with the present rules, as if a delivery had reported it. No entry of the
 * inbox is settled, so a later drain judges the object again without another effect.
 * The caller of this function checks the grant of the session.
 * @param access Authenticated session with its live permission checks.
 * @param submit Ordinary start of the API.
 * @param input Validated request.
 * @returns One outcome for each rule. A session without triggers and an alias without a configured
 * repository are both missing.
 */
export function refreshObject(
  access: SessionAccess,
  submit: SubmitCommand,
  { repository, object }: typeof TriggerRefresh.Type,
): Effect.Effect<typeof TriggerReport.Type, Failure, SqlClient.SqlClient> {
  /** Match the alias of the request. */
  function isNamed({ alias }: Site) {
    return alias === repository;
  }

  return Effect.gen(
    /** Find the repository first, because an unknown one must not cause a request to a host. */
    function* judge() {
      const connection = yield* connect(access, submit);

      if (connection === undefined) {
        return yield* Effect.fail(missing);
      }

      const session = sessionOf(connection);

      const site = session.sites.find(isNamed);

      if (site === undefined) {
        return yield* Effect.fail(missing);
      }

      const target = {
        apiRoot: site.apiRoot,
        repositoryId: site.repositoryId,
        object,
      };

      const outcomes = yield* evaluateObject(session, target, kindsOf(object)).pipe(
        Effect.mapError(serviceFailure),
      );

      return yield* reportOf(access, session.store, outcomes).pipe(Effect.mapError(serviceFailure));
    },
  );
}

/** Show one decision under the alias of its repository, or nothing if it is not configured. */
function showDecision(sites: readonly Site[], decision: StoredDecision): readonly ShownDecision[] {
  const site = siteAt(sites, decision);

  if (site === undefined) {
    return [];
  }

  const { ruleId, object, outcome, reason, runId, recordedAt } = decision;

  return [
    {
      ruleId,
      repository: site.alias,
      object,
      result: outcome,
      reason,
      runId,
      recordedAt,
    },
  ];
}

/** Show one evidence under the alias of its repository, or nothing if it is not configured. */
function showEvidence(sites: readonly Site[], evidence: StoredEvidence): readonly ShownEvidence[] {
  const site = siteAt(sites, evidence);

  if (site === undefined) {
    return [];
  }

  const { ruleId, object, runId, head, runs, observedAt } = evidence;

  return [
    {
      ruleId,
      repository: site.alias,
      object,
      runId,
      head,
      runs,
      observedAt,
    },
  ];
}

/** List the run of a decision, which most decisions do not have. */
function runsOfDecision({ runId }: ShownDecision) {
  return runId === null ? [] : [runId];
}

/** Read the newest decisions that the caller may see. */
const loadDecisions = Effect.fn(function* (
  access: SessionAccess,
  store: TriggerStore,
  sites: readonly Site[],
) {
  /** Show one decision of a configured repository. */
  function show(decision: StoredDecision) {
    return showDecision(sites, decision);
  }

  const stored = yield* store.readDecisions(access.session.projectId, mostDecisions);

  const decisions = stored.flatMap(show);

  const visible = new Set(yield* visibleRuns(access, store, decisions.flatMap(runsOfDecision)));

  /** Detect a decision without a hidden run. */
  function isShown({ runId }: ShownDecision) {
    return runId === null || visible.has(runId);
  }

  return decisions.filter(isShown);
});

/** Read the last evidence of every run that the shown decisions name. */
const loadEvidence = Effect.fn(function* (
  { session }: SessionAccess,
  store: TriggerStore,
  sites: readonly Site[],
  decisions: readonly ShownDecision[],
) {
  const runIds = new Set(decisions.flatMap(runsOfDecision));

  /** Read the evidence of one run. */
  function readRun(runId: string) {
    return store.readEvidence(session.projectId, runId);
  }

  /** Show one evidence of a configured repository. */
  function show(evidence: StoredEvidence) {
    return showEvidence(sites, evidence);
  }

  const stored = yield* Effect.forEach([...runIds], readRun);

  return stored.flat().flatMap(show);
});

/**
 * Show what the triggers of a project did. Neither a host nor a rule is asked. Hidden runs and
 * repositories that are no longer configured are left out.
 * The caller of this function checks the grant of the session.
 * @param access Authenticated session with its live permission checks.
 * @returns The newest decisions first, with the last evidence of the runs that they name. A session
 * without triggers is missing.
 */
export function readTriggers(
  access: SessionAccess,
): Effect.Effect<typeof TriggerState.Type, Failure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Read the decisions first, because they choose the evidence. */
    function* readState() {
      const { triggers } = access.session;

      if (triggers === undefined) {
        return yield* Effect.fail(missing);
      }

      const store = storeOf(access, yield* SqlClient.SqlClient);

      const sites = triggers.sites.flatMap(describeSite);

      const decisions = yield* loadDecisions(access, store, sites).pipe(
        Effect.mapError(serviceFailure),
      );

      const evidence = yield* loadEvidence(access, store, sites, decisions).pipe(
        Effect.mapError(serviceFailure),
      );

      return {
        decisions,
        evidence,
      };
    },
  );
}

/** Leave the operator a record without the cause, which may quote private state. */
function reportDrain(cause: Cause.Cause<TriggerUnavailable>) {
  // The end of the scope interrupts a drain, which is no failure.
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.void;
  }

  return Effect.logError("A drain of the trigger inbox failed. The next wake repeats it");
}

/** Hold at most one waiting wake for a single worker. */
const openWakes = Effect.fn(function* () {
  const wakes = yield* Queue.unbounded<"wake">();

  let isWaiting = false;

  /** Put one wake into the queue, unless one waits there already. */
  function wake() {
    if (isWaiting) {
      return;
    }

    isWaiting = true;

    Effect.runSync(Queue.offer(wakes, "wake"));
  }

  const next = Effect.gen(
    /** Wait for a wake. A call from now on needs another drain, so it must wait anew. */
    function* takeWake() {
      yield* Queue.take(wakes);

      isWaiting = false;
    },
  );

  return {
    wake,
    next,
  };
});

/** Run one drain after another in the scope of the caller. */
const startWorker = Effect.fn(function* (connection: Connection) {
  const { wake, next } = yield* openWakes();

  const session = sessionOf(connection);

  /** Drain the inbox once. A failure or a defect ends this drain alone. */
  function drainOnce() {
    return drainInbox(session, inboxOf(connection, session.sites)).pipe(
      Effect.onError(reportDrain),
      Effect.exit,
    );
  }

  // The start counts as a wake, because entries can wait since the last process ended.
  wake();

  yield* Effect.forkScoped(Effect.forever(next.pipe(Effect.flatMap(drainOnce))));

  const worker: TriggerWorker = {
    wake,
  };

  return worker;
});

/** Ignore a wake of a session that has nothing to drain. */
function ignoreWake() {}

/**
 * Empty the inbox of a session at the start and once after each wake. At most one drain runs, and
 * at most one more waits. The worker ends with the scope of the caller, and open entries stay for
 * the next one.
 * @param access Authenticated session with its live permission checks.
 * @param submit Ordinary start of the API.
 * @returns The way to wake the worker. A session without triggers gets one that does nothing.
 */
export function serveInbox(
  access: SessionAccess,
  submit: SubmitCommand,
): Effect.Effect<
  TriggerWorker,
  never,
  /** Supply the database of the store and the inbox. */
  | SqlClient.SqlClient
  /** Supply the lifetime of the worker. */
  | Scope.Scope
> {
  return Effect.gen(
    /** Start a worker only for a session with triggers. */
    function* serve() {
      const connection = yield* connect(access, submit);

      if (connection === undefined) {
        const idle: TriggerWorker = {
          wake: ignoreWake,
        };

        return idle;
      }

      return yield* startWorker(connection);
    },
  );
}
