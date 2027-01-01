/**
 * Failures of "PoC acceptance evidence" in `docs/execution.md` that strike a run or a route at work: a
 * worker process that is lost, two hosts at one session, two decisions on one plan, and an artifact or
 * a commit that is lost while the route waits for an answer. Each case ends in a proven recovery
 * without a second effect, or in a visible blocker that moves nothing.
 */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { acceptRoute, type ClientStep, RouteStopped, type Steps } from "./acceptance.ts";
import { type HoldCommand, isPlanDecision, type PlanDecision } from "./acceptance-clients.ts";
import {
  expectNothingDelivered,
  expectStopped,
  expectTargetUnmoved,
  loseArtifact,
} from "./acceptance-checks-fixture.ts";
import { deliverChange } from "./acceptance-delivery.ts";
import { openAcceptance, type Site } from "./acceptance-fixture.ts";
import {
  observeSteps,
  pending,
  referencedDigest,
  reportOf,
  reservedDelivery,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  serviceClient,
  sessionsOf,
  type StoredContent,
  type StoredDigest,
  textOf,
  type World,
} from "./acceptance-scenario-fixture.ts";
import type { Run, Ticket } from "./core/guided.ts";
import { actGuided, type GuidedHost, readGuided, startGuided, stepGuided } from "./guided.ts";
import {
  approverClient,
  completedSession,
  launch,
  operatorClient,
  repository,
} from "./guided-fixture.ts";
import type { Options } from "./runtime/opencode.ts";
import { migrateOperations, openCodeStore } from "./runtime/operations.ts";
import { fixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";
import { guidedWorkerExit, type GuidedCrash, workerExit } from "./workflow-fixture.ts";

/** Name the file that the check of a guided run reads. */
const GUIDED_TRACKED = "fixture.txt";

/** Receive the isolated service with its counter of model requests. */
type Service = Parameters<Parameters<typeof fixture>[0]>[0];

/** Describe the client step that approves the plan of a run. */
type Approval = Extract<
  ClientStep,
  {
    /** Select the approval. */
    _tag: "Approve";
  }
>;

/** Name the decision that reaches the server first, or send both at once. */
type Order = PlanDecision | "both";

/** Keep how the approval and the rejection of one plan ended, and what the journal gained. */
type Decisions = {
  /** Name the run that both decided on. */
  readonly step: Approval;

  /** Tell for each client whether it had read the plan before either decision was sent. */
  readonly bothRead: readonly boolean[];

  /** Receive the end of the approval through the plugin. */
  readonly approval: PromiseSettledResult<unknown>;

  /** Receive the end of the rejection on the command line. */
  readonly rejection: PromiseSettledResult<unknown>;

  /** Name the events that the journal gained while the two decisions were sent. */
  readonly recorded: readonly string[];
};

/** Keep how the route and its run ended after the decisions. */
type RouteEnd = {
  /** Receive the result of the route. */
  readonly route: unknown;

  /** Name the phase of the run. */
  readonly phase: Run["progress"]["_tag"];

  /** Count the requests that reached the model. */
  readonly agentRequests: number;
};

/** Receive one event of the journal. */
type JournalEvent = {
  /** Identify the event. */
  readonly id: string;

  /** Name its kind. */
  readonly tag: string;
};

/** List the events of every run. No public function does this, so it reads the tables. */
const journalEvents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<JournalEvent>`select event_id as id, event->>'_tag' as tag
    from tessera_journal join tessera_outbox using(event_id) order by sequence`;
});

/** Take the kind of an event. */
function tagOf({ tag }: JournalEvent) {
  return tag;
}

/** Take the ID of a session or an event. */
function idOf({ id }: Pick<JournalEvent, "id">) {
  return id;
}

/**
 * Read the kinds of the events in the journal and the digests of the reports that count as evidence.
 * No public function counts the saved events and reports, so this reads their tables.
 */
const readRecorded = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const events = yield* journalEvents;

  const reports = yield* sql<StoredDigest>`select a.digest from tessera_artifacts a
    join tessera_evidence using(project_id,owner_id,digest)`;

  return {
    events: events.map(tagOf),
    reports: reports.map(referencedDigest),
  };
});

/** Read the text of every report that counts as evidence. */
const readReportTexts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const found = yield* sql<StoredContent>`select a.content from tessera_artifacts a
    join tessera_evidence using(project_id,owner_id,digest)`;

  return found.map(textOf);
});

/** Run guided operations on the database of the present test. */
function guidedRuns({ database, connection }: DatabaseFixture) {
  /** Install the journal, the OpenCode ledger and the guided state. */
  async function install() {
    await database().runPromise(migrate);

    await database().runPromise(migrateOperations);

    await database().runPromise(migrateGuided);
  }

  /** Start a run and approve its plan, so that only its work remains. */
  async function approvedRun(options: Options, maxAttempts: number) {
    const base = repository(options.directory, "approved");

    const host = await operatorClient(options);

    await install();

    const proposal = launch(base, maxAttempts);

    const first = await database().runPromise(startGuided(host, proposal));

    const approver = await approverClient(options);

    const ready = await database().runPromise(actGuided(approver, first.ticket, "approve"));

    return {
      host,
      ticket: ready.ticket,
    };
  }

  /** Read the stored run. */
  function read(host: GuidedHost, ticket: Ticket) {
    return database().runPromise(readGuided(host, ticket));
  }

  /** Take one step and keep its refusal as a value. */
  function attempt(host: GuidedHost, ticket: Ticket) {
    return database().runPromise(Effect.result(stepGuided(host, ticket)));
  }

  /** Take steps until the run reaches the phase. */
  async function stepUntil(host: GuidedHost, ticket: Ticket, phase: Run["progress"]["_tag"]) {
    for (let taken = 0; taken < 8; taken += 1) {
      const run = await read(host, ticket);

      if (run.progress._tag === phase) {
        return run;
      }

      await database().runPromise(stepGuided(host, run.ticket));
    }

    throw Error(`The run did not reach ${phase}`);
  }

  /** Wait until the session has ended, without advancing the run. */
  function awaitSession(host: GuidedHost, run: Run) {
    return database().runPromise(completedSession(host, run));
  }

  /** List the operations that the ledger holds for the execution. */
  function operationsOf(ticket: Ticket) {
    return database().runPromise(openCodeStore.read(ticket));
  }

  /** Read what the journal and the evidence hold. */
  function recorded() {
    return database().runPromise(readRecorded);
  }

  /** Read the text of every report that counts as evidence. */
  function reportTexts() {
    return database().runPromise(readReportTexts);
  }

  /** Let one worker process continue the run and return its exit code. */
  function work(
    options: Options,
    ticket: Ticket,
    crash: typeof GuidedCrash.Type,
    signal: AbortSignal,
  ) {
    const exited = guidedWorkerExit(options, connection, ticket, crash, signal);

    return workerExit(exited, crash);
  }

  return {
    approvedRun,
    read,
    attempt,
    stepUntil,
    awaitSession,
    operationsOf,
    recorded,
    reportTexts,
    work,
  };
}

/** Run the guided operations of one test. */
type Guided = ReturnType<typeof guidedRuns>;

/** List the sessions of the service itself, which the ledger may not know. */
async function sessionIds(options: Options) {
  const sessions = await sessionsOf(options);

  return sessions.map(idOf);
}

/** Recognize a message that a client sent to a session. */
function isPrompt({
  type,
}: {
  /** Name the kind of the message. */
  readonly type: string;
}) {
  return type === "user";
}

/** Count the prompts that one session of the service has received. */
async function promptsOf(options: Options, sessionID: string) {
  const page = await serviceClient(options).message.list({
    sessionID,
    limit: 100,
    order: "asc",
  });

  return page.data.filter(isPrompt).length;
}

/** Count the prompts of every session that the service holds, one number for each session. */
async function promptsPerSession(options: Options) {
  const sessions = await sessionIds(options);

  /** Count the prompts of one of these sessions. */
  function countPrompts(sessionID: string) {
    return promptsOf(options, sessionID);
  }

  return Promise.all(sessions.map(countPrompts));
}

/** Name the checkout in which the run works. */
function leaseDirectory({ progress }: Run) {
  if (!("lease" in progress)) {
    throw Error("The run has no checkout");
  }

  return progress.lease.path;
}

/** Crash the worker once the service has the session, and read what was saved. */
async function crashAfterCreation(guided: Guided, options: Options, signal: AbortSignal) {
  const { host, ticket } = await guided.approvedRun(options, 2);

  const exit = await guided.work(options, ticket, "created", signal);

  return {
    ticket,
    exit,
    interrupted: await guided.read(host, ticket),
    sessions: await sessionIds(options),
    operations: await guided.operationsOf(ticket),
  };
}

/** Require a crash that left one session in the service and none in the ledger. */
function expectUnsavedSession({
  exit,
  interrupted,
  sessions,
  operations,
}: Awaited<ReturnType<typeof crashAfterCreation>>) {
  expect(exit).toBe(75);

  expect(interrupted.progress._tag).toBe("locate");

  expect(sessions).toHaveLength(1);

  expect(operations).toMatchObject([
    {
      session: null,
      submitted: false,
    },
  ]);
}

/** Let a resumed worker and then a new host try to continue the run. */
async function resumeUnsaved(
  guided: Guided,
  { options, calls }: Service,
  signal: AbortSignal,
  { ticket, interrupted }: Awaited<ReturnType<typeof crashAfterCreation>>,
) {
  const exit = await guided.work(options, ticket, "never", signal);

  const next = await operatorClient(options);

  const refused = await guided.attempt(next, interrupted.ticket);

  return {
    exit,
    refused,
    run: await guided.read(next, ticket),
    sessions: await sessionIds(options),
    prompts: await promptsPerSession(options),
    calls: calls(),
  };
}

/** Require a visible blocker that changed neither the run nor the service. */
function expectBlockedRun(
  resumed: Awaited<ReturnType<typeof resumeUnsaved>>,
  { interrupted, sessions }: Awaited<ReturnType<typeof crashAfterCreation>>,
) {
  // The exit code shows neither that the worker reached the step nor why it failed, and the stored
  // workflow names no reason either: `registerGuided` in `guided.ts` replaces every error of a step
  // with one general message. The step of the new host shows the reason for the same saved run.
  expect(resumed.exit).toBe(1);

  expect(resumed.refused).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "UnknownOutcome",
    },
  });

  expect(resumed.run).toEqual(interrupted);

  expect(resumed.sessions).toEqual(sessions);

  expect(resumed.prompts).toEqual([0]);

  expect(resumed.calls).toBe(0);
}

/** Lose the process between the creation of the session and the saving of its ID. */
async function lostSessionId(guided: Guided, service: Service, signal: AbortSignal) {
  const crashed = await crashAfterCreation(guided, service.options, signal);

  expectUnsavedSession(crashed);

  const resumed = await resumeUnsaved(guided, service, signal, crashed);

  expectBlockedRun(resumed, crashed);
}

/** Crash the worker once the service has accepted the prompt, and read what was saved. */
async function crashAfterPrompt(guided: Guided, options: Options, signal: AbortSignal) {
  // One attempt, so that a refused check ends the run instead of prompting a correction.
  const { host, ticket } = await guided.approvedRun(options, 1);

  const exit = await guided.work(options, ticket, "after", signal);

  return {
    host,
    ticket,
    exit,
    submitted: await guided.read(host, ticket),
    sessions: await sessionIds(options),
  };
}

/** Require a crash that left one submitted prompt to observe. */
function expectSubmittedRun({
  exit,
  submitted,
  sessions,
}: Awaited<ReturnType<typeof crashAfterPrompt>>) {
  expect(exit).toBe(72);

  expect(submitted.progress._tag).toBe("observe");

  expect(sessions).toHaveLength(1);
}

/** Edit the checked file once the session has ended, then let a new worker finish the run. */
async function editAndResume(
  guided: Guided,
  { options, calls }: Service,
  signal: AbortSignal,
  { host, ticket, submitted }: Awaited<ReturnType<typeof crashAfterPrompt>>,
) {
  await guided.awaitSession(host, submitted);

  writeFileSync(join(leaseDirectory(submitted), GUIDED_TRACKED), "edited after the crash");

  const exit = await guided.work(options, ticket, "never", signal);

  return {
    exit,
    ended: await guided.read(host, ticket),
    sessions: await sessionIds(options),
    prompts: await promptsPerSession(options),
    calls: calls(),
    reports: await guided.reportTexts(),
  };
}

/** Decode one report, which is JSON text. */
function parseReport(text: string): unknown {
  return JSON.parse(text);
}

/** Require a failed check of the edited content in the same session, without a second prompt. */
function expectRefusedEdit(
  resumed: Awaited<ReturnType<typeof editAndResume>>,
  { sessions }: Awaited<ReturnType<typeof crashAfterPrompt>>,
) {
  expect(resumed.exit).toBe(0);

  // The check passes only the old content, so a success would mean that it did not see the edit.
  expect(resumed.ended.progress._tag).toBe("failed");

  // The database of the test holds this run alone, so the only report is the one of its check.
  expect(resumed.reports.map(parseReport)).toMatchObject([
    {
      entries: [
        {
          criterion: "tracked",
          check: "failed",
          operation: "completed",
        },
      ],
    },
  ]);

  expect(resumed.sessions).toEqual(sessions);

  expect(resumed.prompts).toEqual([1]);

  expect(resumed.calls).toBe(1);
}

/** Edit the checked file after the prompt was accepted and before a new process takes over. */
async function editedAfterLostProcess(guided: Guided, service: Service, signal: AbortSignal) {
  const crashed = await crashAfterPrompt(guided, service.options, signal);

  expectSubmittedRun(crashed);

  const resumed = await editAndResume(guided, service, signal, crashed);

  expectRefusedEdit(resumed, crashed);
}

/** Hold whoever passes until the test releases it, and tell whether anyone arrived. */
function barrier() {
  const arrival = pending();
  const release = pending();

  let reached = false;

  return {
    arrived: arrival.done,

    /** Tell whether anyone has arrived so far. */
    reached: () => reached,

    release: release.settle,

    /** Report the arrival and wait for the release. */
    async pass() {
      reached = true;

      arrival.settle();

      await release.done;
    },
  };
}

/** Let the barrier hold each read of a session history before it reaches the service. */
function holdingHistory(options: Options, gate: ReturnType<typeof barrier>): Options {
  const transport = options.fetch ?? fetch;

  return {
    ...options,

    /** Wait at the barrier before a read of a history, and send every request unchanged. */
    fetch: async (request, init) => {
      const { pathname } = new URL(request instanceof Request ? request.url : request);

      if (/\/session\/[^/]+\/message$/u.test(pathname)) {
        await gate.pass();
      }

      return transport(request, init);
    },
  };
}

/** Count every check of a host, and let it wait at the barrier if there is one. */
function countingChecks(
  host: GuidedHost,
  count: () => void,
  gate?: ReturnType<typeof barrier>,
): GuidedHost {
  return {
    ...host,

    /** Count the check, wait at the barrier and then run the check of the host. */
    test: async (input) => {
      count();

      await gate?.pass();

      return host.test(input);
    },
  };
}

/** Take the first step up to the barrier, then all of the second work, then finish the first. */
async function overlap<A, B>(
  gate: ReturnType<typeof barrier>,
  first: () => Promise<A>,
  second: () => Promise<B>,
) {
  const holding = first();

  // The first step ends the wait too, so that a barrier that it never reaches cannot hang the test.
  await Promise.race([gate.arrived, holding]);

  const reached = gate.reached();

  // A second step that fails must not leave the first one waiting at the barrier.
  const other = await second().finally(gate.release);

  return {
    reached,
    held: await holding,
    other,
  };
}

/** Receive how one step ended. */
type Attempt = Awaited<ReturnType<Guided["attempt"]>>;

/** Keep how one step and the work that overlapped it ended. */
type Overlap<Other = Attempt> = {
  /** Tell whether the first step reached the barrier. */
  readonly reached: boolean;

  /** Receive the end of the step that waited at the barrier. */
  readonly held: Attempt;

  /** Receive the end of what ran meanwhile. */
  readonly other: Other;
};

/** Require that only one of two observations of the same cursor was saved. */
function expectOneObservation(
  { reached, held, other }: Overlap,
  repeated: Attempt,
  { cursor }: Ticket,
) {
  expect(reached).toBe(true);

  expect(other).toMatchObject({
    _tag: "Success",
    success: {
      cursor: cursor + 1,
    },
  });

  // Both read the same cursor, so the slower one must not save its observation.
  expect(held).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "Uncertain",
    },
  });

  // Its next step learns the saved cursor and does nothing else.
  expect(repeated).toEqual(other);
}

/** Let a second host observe while the first one still reads the history of the session. */
async function raceObservations(guided: Guided, options: Options, observing: Run) {
  const history = barrier();

  const heldObserver = await operatorClient(holdingHistory(options, history));

  const otherObserver = await operatorClient(options);

  /** Observe through the host whose reading of the history waits at the barrier. */
  function observeHeld() {
    return guided.attempt(heldObserver, observing.ticket);
  }

  /** Observe through the other host, which nothing holds. */
  function observeMeanwhile() {
    return guided.attempt(otherObserver, observing.ticket);
  }

  const observation = await overlap(history, observeHeld, observeMeanwhile);

  return {
    observation,
    repeated: await observeHeld(),
    otherObserver,
  };
}

/** Step once to learn the saved cursor, then step again with the ticket that this returned. */
async function stepTwice(guided: Guided, host: GuidedHost, ticket: Ticket) {
  const learned = await guided.attempt(host, ticket);

  if (learned._tag !== "Success") {
    throw Error("The second host learned no cursor");
  }

  return {
    learned,
    again: await guided.attempt(host, learned.success),
  };
}

/**
 * Require one check, and a second host that learned the cursor of the intent to check and could not
 * go on from it while the check was running.
 */
function expectOneCheck(
  { reached, held, other }: Overlap<Awaited<ReturnType<typeof stepTwice>>>,
  checks: number,
  { cursor }: Ticket,
) {
  expect(reached).toBe(true);

  // The second host finds the saved intent to check and only learns its cursor.
  expect(other.learned).toMatchObject({
    _tag: "Success",
    success: {
      cursor: cursor + 1,
    },
  });

  // At the current cursor it finds a check without an end, which it must not repeat.
  expect(other.again).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "Uncertain",
    },
  });

  expect(held).toMatchObject({
    _tag: "Success",
    success: {
      cursor: cursor + 2,
    },
  });

  expect(checks).toBe(1);
}

/** Read the end of the run, what counts as recorded and what the service received. */
async function resultOf(
  guided: Guided,
  { options, calls }: Service,
  host: GuidedHost,
  ticket: Ticket,
) {
  const { progress } = await guided.read(host, ticket);

  return {
    progress,
    recorded: await guided.recorded(),
    prompts: await promptsPerSession(options),
    calls: calls(),
  };
}

/** Require one end of the run, one report and one prompted session. */
function expectOneResult({
  progress,
  recorded,
  prompts,
  calls,
}: Awaited<ReturnType<typeof resultOf>>) {
  expect(recorded).toEqual({
    events: ["ExecutionStarted", "ApprovalRequested", "ApprovalGranted", "ExecutionSucceeded"],
    reports: [
      reportOf({
        progress,
      }),
    ],
  });

  expect(prompts).toEqual([1]);

  expect(calls).toBe(1);
}

/** Let a second host step while the check of the first one is still running. */
async function raceChecks(
  guided: Guided,
  service: Service,
  host: GuidedHost,
  other: GuidedHost,
  verifying: Run,
) {
  const check = barrier();

  let checks = 0;

  /** Count the checks of both hosts together. */
  function count() {
    checks += 1;
  }

  /** Check through the first host, whose check waits at the barrier. */
  function checkHeld() {
    return guided.attempt(countingChecks(host, count, check), verifying.ticket);
  }

  /** Let the other host step twice meanwhile. */
  function stepMeanwhile() {
    return stepTwice(guided, countingChecks(other, count), verifying.ticket);
  }

  const verification = await overlap(check, checkHeld, stepMeanwhile);

  const result = await resultOf(guided, service, host, verifying.ticket);

  return {
    verification,
    checks,
    result,
  };
}

/** Let two hosts observe and then check one completed session while the other is at work. */
async function twoObservers(guided: Guided, service: Service) {
  const { options } = service;

  const { host, ticket } = await guided.approvedRun(options, 2);

  const observing = await guided.stepUntil(host, ticket, "observe");

  await guided.awaitSession(host, observing);

  const observed = await raceObservations(guided, options, observing);

  expectOneObservation(observed.observation, observed.repeated, observing.ticket);

  const verifying = await guided.stepUntil(host, ticket, "verify");

  const checked = await raceChecks(guided, service, host, observed.otherObserver, verifying);

  expectOneCheck(checked.verification, checked.checks, verifying.ticket);

  expectOneResult(checked.result);
}

/** Hold each of the two decisions at a barrier of its own and let every other command pass. */
function decisionGates() {
  const approve = barrier();
  const reject = barrier();

  const gates = {
    approve,
    reject,
  };

  /** Keep a decision at its barrier. */
  const hold: HoldCommand = ({ command }) =>
    isPlanDecision(command) ? gates[command].pass() : Promise.resolve();

  return {
    ...gates,
    hold,
  };
}

/** Take the end of a sent decision as a value, whether the server accepted or refused it. */
async function endOf(sent: Promise<unknown>) {
  const [end] = await Promise.allSettled([sent]);

  return end;
}

/** Let the decisions through: the second one after the first has ended, or both at once. */
async function letThrough(
  gates: ReturnType<typeof decisionGates>,
  order: Order,
  ends: Readonly<Record<PlanDecision, Promise<unknown>>>,
) {
  if (order === "both") {
    gates.approve.release();

    gates.reject.release();

    return;
  }

  gates[order].release();

  await ends[order];

  gates[order === "approve" ? "reject" : "approve"].release();
}

/** Send both decisions and let them reach the server in the given order, after both read the plan. */
async function sendDecisions(world: World, step: Approval, order: Order) {
  const gates = decisionGates();

  world.holdCommands(gates.hold);

  const ends = {
    approve: endOf(world.steps.client(step)),
    reject: endOf(Effect.runPromise(world.rejectPlan(step))),
  };

  // A client that fails before its decision ends the wait too, so no decision stays held.
  await Promise.race([gates.approve.arrived, ends.approve]);

  await Promise.race([gates.reject.arrived, ends.reject]);

  const bothRead = [gates.approve.reached(), gates.reject.reached()];

  await letThrough(gates, order, ends);

  return {
    step,
    bothRead,
    approval: await ends.approve,
    rejection: await ends.reject,
  };
}

/** Name the kinds of the events that the journal did not hold before. */
function gainedEvents(before: readonly JournalEvent[], after: readonly JournalEvent[]) {
  const known = new Set(before.map(idOf));

  /** Recognize an event that is new. */
  function isNew({ id }: JournalEvent) {
    return !known.has(id);
  }

  const gained = after.filter(isNew);

  return gained.map(tagOf);
}

/** Send the rejection of the approver together with the approval of the plugin. */
function decidingBothWays(world: World, order: Order, sql: SqlClient.SqlClient) {
  let taken: Decisions | undefined;

  /** List the events of the journal from outside of the route. */
  function readJournal() {
    return Effect.runPromise(journalEvents.pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }

  const both: Steps = {
    ...world.steps,

    /** Send every step unchanged, but send the approval together with the rejection. */
    client: async (step) => {
      if (step._tag !== "Approve") {
        await world.steps.client(step);

        return;
      }

      const before = await readJournal();

      const sent = await sendDecisions(world, step, order);

      taken = {
        ...sent,
        recorded: gainedEvents(before, await readJournal()),
      };

      // The route goes on only if its approval counted.
      if (sent.approval.status === "rejected") {
        throw sent.approval.reason;
      }
    },
  };

  /** Give the decisions after the route asked for them. */
  function decisions() {
    if (!taken) {
      throw Error("No client approved a plan");
    }

    return taken;
  }

  return {
    steps: both,
    decisions,
  };
}

/** Take how a sent decision ended. */
function statusOf({ status }: PromiseSettledResult<unknown>) {
  return status;
}

/** Recognize the decision that the server refused. */
function isRefused(end: PromiseSettledResult<unknown>): end is PromiseRejectedResult {
  return end.status === "rejected";
}

/** Require one decision that counted, recorded once, and one refusal that names the conflict. */
function expectOneDecision({ bothRead, approval, rejection, recorded }: Decisions, order: Order) {
  const ends = [approval, rejection];
  const approved = approval.status === "fulfilled";

  expect(bothRead).toEqual([true, true]);

  expect(ends.map(statusOf).toSorted()).toEqual(["fulfilled", "rejected"]);

  // In a fixed order the first decision counts. Sent at once, either of the two may.
  if (order !== "both") {
    expect(approved).toBe(order === "approve");
  }

  expect(recorded).toHaveLength(1);

  expect(recorded.includes("ApprovalGranted")).toBe(approved);

  const refusal: unknown = ends.find(isRefused)?.reason;

  // The server answers `version` when another decision has already moved the run.
  expect(refusal).toMatchObject({
    _tag: "ClientRefused",
    reply: {
      error: "version",
    },
  });
}

/** Require the end that follows from the decision that counted. */
function expectMatchingEnd(
  { site }: World,
  approved: boolean,
  { route, phase, agentRequests }: RouteEnd,
) {
  if (approved) {
    expect(route).toMatchObject({
      _tag: "Success",
      success: {
        _tag: "Integrated",
      },
    });

    expect(phase).toBe("succeeded");

    expect(agentRequests).toBeGreaterThan(0);

    return;
  }

  expect(route).toMatchObject({
    _tag: "Failure",
  });

  expect(["cancelled", "failed"]).toContain(phase);

  expect(agentRequests).toBe(0);

  expectTargetUnmoved(site);
}

/** Require one decision that counted and the end of the run and of the route that follows it. */
function expectDecidedRun(world: World, decisions: Decisions, end: RouteEnd, order: Order) {
  expectOneDecision(decisions, order);

  expectMatchingEnd(world, decisions.approval.status === "fulfilled", end);
}

/** Read the phase of the run of a route. */
const phaseOf = Effect.fn(function* (
  { installation }: World,
  { runId, executionId }: Pick<Approval, "runId" | "executionId">,
) {
  const { progress } = yield* readGuided(installation.guided, {
    projectId: installation.accounts.projectId,
    runId,
    executionId,
  });

  return progress._tag;
});

/** Decide both ways on the plan of a run of its own, and follow that run to its end. */
const decideOnRun = Effect.fn(function* (order: Order) {
  const world = yield* openAcceptance("terminal");

  const sql = yield* SqlClient.SqlClient;

  const { steps, decisions } = decidingBothWays(world, order, sql);

  const route = yield* Effect.result(acceptRoute(world.installation, steps));

  const taken = decisions();

  const end: RouteEnd = {
    route,
    phase: yield* phaseOf(world, taken.step),
    agentRequests: world.site.agentRequests(),
  };

  expectDecidedRun(world, taken, end, order);
});

/** Show both fixed orders and then both decisions at once, each on a run of its own. */
const conflictingDecisions = Effect.fn(function* () {
  yield* Effect.scoped(decideOnRun("approve"));

  yield* Effect.scoped(decideOnRun("reject"));

  yield* Effect.scoped(decideOnRun("both"));
});

/**
 * Require a stop for the missing evidence, no question to the approver and no reservation. The case
 * of the lost commit shows that the same two observers see a question and a reservation.
 */
function expectStoppedBeforeApprover(
  { site }: World,
  { asked }: ReturnType<typeof observeSteps>,
  stopped: unknown,
) {
  expect(stopped).toMatchObject({
    _tag: "EvidenceUnavailable",
  });

  expect(asked).toEqual([]);

  expectNothingDelivered(site);
}

/** Lose the stored requirements while the reviewer reads the change. */
function losingRequirements({ steps }: World, sql: SqlClient.SqlClient): Steps {
  return {
    ...steps,

    /** Remove the stored requirements, then let the reviewer judge. */
    review: async (change) => {
      const loss = loseArtifact("requirements");

      await Effect.runPromise(loss.pipe(Effect.provideService(SqlClient.SqlClient, sql)));

      return steps.review(change);
    },
  };
}

/** Lose the requirements artifact during the review and require a stop before the approver. */
const lostArtifact = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const sql = yield* SqlClient.SqlClient;

  const observed = observeSteps(losingRequirements(world, sql));

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectStoppedBeforeApprover(world, observed, stopped);
});

/**
 * Delete one loose object and return the function that writes it back. It fails if Git does not keep
 * the object as a file of its own.
 */
function removeLooseObject({ directory }: Site, id: string) {
  const path = join(directory, ".git", "objects", id.slice(0, 2), id.slice(2));

  const bytes = readFileSync(path);

  unlinkSync(path);

  /** Put the same bytes back in the same place. */
  return function restore() {
    writeFileSync(path, bytes);
  };
}

/** Take the approved delivery that a stop of the delivery names. */
function deliveryOf(stopped: unknown) {
  const delivery = stopped instanceof RouteStopped ? stopped.delivery : null;

  if (!delivery) {
    throw Error("The stop names no delivery");
  }

  return delivery;
}

/** Lose the commit on offer while the approver decides, and keep the way to bring it back. */
function losingCommit({ site, steps }: World) {
  /** Fail, because no commit has been removed yet. */
  function nothingRemoved() {
    throw Error("No approver was asked");
  }

  let restore: () => void = nothingRemoved;

  const losing: Steps = {
    ...steps,

    /** Remove the commit on offer, then let the approver answer. */
    approveDelivery: (scope) => {
      restore = removeLooseObject(site, scope.candidate);

      return steps.approveDelivery(scope);
    },
  };

  return {
    steps: losing,

    /** Write the lost commit back. */
    restore: () => restore(),
  };
}

/** Keep how the route and the repeated delivery of its change ended. */
type RepeatedDelivery = {
  /** Supply how the route ended without the commit. */
  readonly stopped: unknown;

  /** Supply how the same delivery ended once the commit was back. */
  readonly again: unknown;
};

/**
 * Require that the delivery stays uncertain although its commit is back: the repeated call only
 * inspects the recorded operation and does not move the target.
 */
function expectUncertainForGood(
  { site }: World,
  { asked }: ReturnType<typeof observeSteps>,
  { stopped, again }: RepeatedDelivery,
) {
  expectStopped(stopped, "delivery", "Uncertain");

  const delivery = deliveryOf(stopped);

  expect(asked).toEqual([delivery.scope]);

  expectStopped(again, "delivery", "Uncertain");

  expect(deliveryOf(again)).toEqual(delivery);

  /** Look the commit up with the command by which `state/recovery.md` checks a restored commit. */
  function findCommit() {
    return site.git("cat-file", "-e", delivery.scope.candidate);
  }

  expect(findCommit).not.toThrow();

  expect(reservedDelivery(site)).toBe(true);

  expectTargetUnmoved(site);
}

/** Lose the commit during the approval, bring it back and repeat the same delivery. */
const lostCommit = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const losing = losingCommit(world);

  const observed = observeSteps(losing.steps);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  losing.restore();

  // With the commit back, only the record of the first attempt keeps the target still.
  const again = yield* Effect.flip(deliverChange(world.installation, deliveryOf(stopped)));

  expectUncertainForGood(world, observed, {
    stopped,
    again,
  });
});

/** Register the cases that interrupt or double the worker of a guided run. */
function guidedFailures(database: DatabaseFixture) {
  const guided = guidedRuns(database);

  test(
    "a process lost before it saved the session ID leaves the run blocked without a second session",
    ({ signal }) => fixture((service) => lostSessionId(guided, service, signal), "complete"),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "an edit after a lost process is checked in the same session without a second prompt",
    ({ signal }) =>
      fixture((service) => editedAfterLostProcess(guided, service, signal), "complete"),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "two hosts that observe and check one session at once save one result and run one check",
    () => fixture((service) => twoObservers(guided, service), "complete"),
    ROUTE_TIMEOUT_MS,
  );
}

/** Register the cases that disturb the decisions and the evidence of the whole route. */
function routeFailures(database: DatabaseFixture) {
  const run = scenarioRunner(database);

  // This case takes three routes, one for each way to send the two decisions.
  test(
    "of an approval and a rejection sent at once only one decides the run",
    ({ signal }) => run(conflictingDecisions(), signal),
    3 * ROUTE_TIMEOUT_MS,
  );

  test(
    "a stage artifact lost during the review stops the route before the approver is asked",
    ({ signal }) => run(lostArtifact(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a commit lost during the approval stops the delivery before the target moves",
    ({ signal }) => run(lostCommit(), signal),
    ROUTE_TIMEOUT_MS,
  );
}

postgresSuite("Failures of the accepted route", (database) => {
  guidedFailures(database);

  routeFailures(database);
});
