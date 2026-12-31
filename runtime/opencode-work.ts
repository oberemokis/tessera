import { Effect } from "effect";
import { uncertain } from "./operations.ts";
import type { RuntimeFailure, Target } from "./runtime.ts";
import {
  finalRest,
  parkedResults,
  type SessionRound,
  type StartedWork,
  type WorkHistory,
  workHistory,
  type WorkResult,
} from "./work-history.ts";
import type { NewWork, SavedWork, WorkStore } from "./work-store.ts";
import { decideWork, type WorkDecision, type WorkObservation, type WorkUnit } from "./work.ts";

/** Bound the background work that one attempt may account for. */
export const workLimit = 32;

/** What OpenCode says about one command. */
export type CommandReport = {
  /** Report the state of its process. */
  readonly status:
    /** The process still runs, even if its job was cancelled. */
    | "running"
    /** The process ended by itself. */
    | "exited"
    /** OpenCode ended the process on request. */
    | "killed"
    /** OpenCode ended the process because its time was over. */
    | "timeout"
    /** The service does not know the command. It forgets every command when it restarts. */
    | "missing";

  /** Receive the exit code. A process that a signal ended has none. */
  readonly exit?: number;
};

/** Background work that OpenCode lists as running. */
export type RunningJob = {
  /** Identify the job. */
  readonly id: string;

  /** Identify the session that started it. */
  readonly session: string;

  /** Identify its shell or its child session. Other kinds of jobs have neither. */
  readonly native?: string;

  /** Tell what `native` identifies. It is absent for other kinds of jobs. */
  readonly kind?: StartedWork["kind"];
};

/** Read what OpenCode says about a session and its background work. Every read needs access. */
export type WorkReader = {
  /** Read all messages of a session in their order. */
  readonly history: (session: string) => Effect.Effect<readonly unknown[], RuntimeFailure>;

  /** Read the entries that wait in the inbox of a session. */
  readonly inbox: (session: string) => Effect.Effect<readonly unknown[], RuntimeFailure>;

  /** Read one command by the ID of its shell. */
  readonly command: (shell: string) => Effect.Effect<CommandReport, RuntimeFailure>;

  /** List the running jobs of a session and of all sessions below it. */
  readonly jobs: (session: string) => Effect.Effect<readonly RunningJob[], RuntimeFailure>;

  /** Read every session below a session, each with the session directly above it. */
  readonly descendants: (
    session: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, RuntimeFailure>;

  /** Read the IDs of all active sessions. */
  readonly active: Effect.Effect<ReadonlySet<string>, RuntimeFailure>;
};

/** One read of a session and of its background work. */
export type WorkSnapshot = {
  /** Identify the session that Tessera prompted. */
  readonly session: string;

  /** Hold the history of this session and of each child that it started, by session ID. */
  readonly histories: ReadonlyMap<string, WorkHistory>;

  /**
   * Hold the history of every other session below the prompted one, by session ID. No call of the
   * sessions above explains them, but their commands can still write.
   */
  readonly strays: ReadonlyMap<string, WorkHistory>;

  /** Hold what OpenCode says about each command that all these sessions started, by shell ID. */
  readonly commands: ReadonlyMap<string, CommandReport>;

  /** List the running jobs below the session. */
  readonly jobs: readonly RunningJob[];

  /** Hold every session below the prompted one, each with the session directly above it. */
  readonly below: ReadonlyMap<string, string>;

  /** Hold the IDs of the active sessions, read after everything above. */
  readonly active: ReadonlySet<string>;

  /** Hold the keys of the units whose end was saved earlier. */
  readonly ended: ReadonlySet<string>;
};

/** Background work together with the session that started it. */
type OwnedWork = StartedWork & {
  /** Identify the session that started the work. */
  readonly session: string;
};

/** The background work of the prompted session and of the children that it started. */
type StartedTree = {
  /** The work that the prompted session started, in the order of its calls. */
  readonly own: readonly OwnedWork[];

  /** The starts of each child by its session ID, in the order of the first starts. */
  readonly children: ReadonlyMap<string, readonly OwnedWork[]>;

  /** The work that these children started, child by child. */
  readonly nested: readonly OwnedWork[];
};

/** Tell whether the work is a child session. */
function isChild({ kind }: StartedWork) {
  return kind === "child";
}

/** Tell whether the work is a command. */
function isCommand({ kind }: StartedWork) {
  return kind === "command";
}

/** Return the ID of the child session or of the shell. */
function nativeOf({ native }: StartedWork) {
  return native;
}

/** Return the history of a session, whether or not a call explains the session. */
function historyOf({ histories, strays }: WorkSnapshot, session: string) {
  return histories.get(session) ?? strays.get(session);
}

/** List the work that one session started, in the order of its calls. */
function startsOf(snapshot: WorkSnapshot, session: string): readonly OwnedWork[] {
  /** Keep the session beside its work. */
  function withSession(work: StartedWork): OwnedWork {
    return {
      ...work,
      session,
    };
  }

  return historyOf(snapshot, session)?.started.map(withSession) ?? [];
}

/** Collect the starts of each child. A child that is started again keeps its first place. */
function groupChildren(own: readonly OwnedWork[]) {
  return Map.groupBy(own.filter(isChild), nativeOf);
}

/** Collect the work of the prompted session and of its children. */
function startedTree(snapshot: WorkSnapshot): StartedTree {
  /** List the work that one child started. */
  function nestedStarts(child: string) {
    return startsOf(snapshot, child);
  }

  const own = startsOf(snapshot, snapshot.session);

  const children = groupChildren(own);

  return {
    own,
    children,
    nested: [...children.keys()].flatMap(nestedStarts),
  };
}

/** Tell whether the last round of a session has not ended. No round at all proves no end. */
function endsPending({ rounds }: WorkHistory) {
  return (rounds.at(-1)?.outcome ?? "pending") === "pending";
}

/** Tell whether a session is active and its history was read, so that a new call can show up. */
function canStillExplain({ histories, active }: WorkSnapshot, session: string) {
  return histories.has(session) && active.has(session);
}

/** Tell whether the history of a session was read before the session came to rest. */
function wasReadWorking({ histories }: WorkSnapshot, session: string) {
  const history = histories.get(session);

  return history !== undefined && endsPending(history);
}

/** Tell whether the next read of a session can show the start of a session directly below it. */
function canStillName(snapshot: WorkSnapshot, above: string) {
  return canStillExplain(snapshot, above) || wasReadWorking(snapshot, above);
}

/** List the sessions without a start that no history above them can name any more. */
function unnamedSessions(snapshot: WorkSnapshot): readonly string[] {
  /** Tell whether the start of a session cannot show up any more. */
  function isUnnamed(session: string) {
    const above = snapshot.below.get(session);

    return above === undefined || !canStillName(snapshot, above);
  }

  return [...snapshot.strays.keys()].filter(isUnnamed);
}

/** List the commands of these sessions, session by session. */
function unnamedCommands(snapshot: WorkSnapshot): readonly OwnedWork[] {
  /** List the commands that one session started. */
  function commandsIn(session: string) {
    return startsOf(snapshot, session).filter(isCommand);
  }

  // The start of the session can change what the stage needs, and a saved unit never changes.
  return unnamedSessions(snapshot).flatMap(commandsIn);
}

/** Describe the turn of the session that Tessera prompted. */
export function turnUnit(session: string): NewWork {
  return {
    key: session,
    kind: "turn",
    needs: "outcome",
    native: {
      session,
    },
  };
}

/** Say what the stage needs from a command. An interrupted call leaves no check to wait for. */
function commandNeeds({ foreground }: StartedWork): NewWork["needs"] {
  return foreground ? "nothing" : "check";
}

/** Describe one command together with what the stage needs from it. */
function commandUnit({ key, native, session }: OwnedWork, needs: NewWork["needs"]): NewWork {
  return {
    key,
    kind: "command",
    needs,
    native: {
      shell: native,
      session,
    },
  };
}

/** Describe one start of a child or one command. */
function startedUnit(work: OwnedWork): NewWork {
  const { key, kind, native, session } = work;

  if (kind === "child") {
    return {
      key,
      kind,
      needs: "outcome",
      native: {
        session: native,
        parent: session,
      },
    };
  }

  return commandUnit(work, commandNeeds(work));
}

/** Describe a command of a session without a start. The stage waits for its end and no check. */
function unnamedUnit(work: OwnedWork) {
  return commandUnit(work, "nothing");
}

/** List the units that the attempt has to account for, starting with its turn. */
export function workUnits(snapshot: WorkSnapshot): readonly NewWork[] {
  const { own, nested } = startedTree(snapshot);

  // A child of a child gets no unit, so that the report about it blocks the attempt.
  return [
    turnUnit(snapshot.session),
    ...own.map(startedUnit),
    ...nested.filter(isCommand).map(startedUnit),
    ...unnamedCommands(snapshot).map(unnamedUnit),
  ];
}

/** Report work that still goes on. */
function runningReport(key: string): WorkObservation {
  return {
    key,
    outcome: "pending",
    process: "running",
  };
}

/** Report work whose end nothing proves. */
function unprovenReport(key: string): WorkObservation {
  return {
    key,
    outcome: "unknown",
    process: "unverifiable",
  };
}

/** Report work that ended and ran no check. */
function endedReport(key: string, outcome: WorkObservation["outcome"]): WorkObservation {
  return {
    key,
    outcome,
    process: "exited",
  };
}

/** Report a command that was stopped before its check could give a verdict. */
function stoppedReport(key: string): WorkObservation {
  return {
    key,
    outcome: "failed",
    check: "inconclusive",
    process: "exited",
  };
}

/** Report a command that ended. Only a signal leaves no exit code behind. */
function exitedReport(key: string, exit: CommandReport["exit"]): WorkObservation {
  if (exit === undefined) {
    return stoppedReport(key);
  }

  // The command itself succeeded even if its check failed, so the two facts stay apart.
  return {
    key,
    outcome: "succeeded",
    check: exit === 0 ? "passed" : "failed",
    process: "exited",
  };
}

/** Tell whether a result is about this work. */
function isResultOf(result: WorkResult, work: StartedWork) {
  return result.kind === work.kind && result.native === work.native;
}

/** Find the result that proves the end of a command. A cancelled one does not. */
function findCompletedResult(snapshot: WorkSnapshot, work: OwnedWork) {
  /** Tell whether a result says that this command ended by itself. */
  function isCompletion(result: WorkResult) {
    return isResultOf(result, work) && result.state === "completed";
  }

  return historyOf(snapshot, work.session)?.results.find(isCompletion);
}

/** Report a command that the service forgot from the history of its session. */
function forgottenReport(snapshot: WorkSnapshot, work: OwnedWork) {
  const result = findCompletedResult(snapshot, work);

  return result === undefined ? unprovenReport(work.key) : exitedReport(work.key, result.exit);
}

/** The answer that counts when the snapshot holds none about a command. */
const noAnswer: CommandReport = {
  status: "missing",
};

/** Report one command. The answer of the service about its process decides. */
function commandReport(snapshot: WorkSnapshot, work: OwnedWork): WorkObservation {
  const answer = snapshot.commands.get(work.native) ?? noAnswer;

  switch (answer.status) {
    case "running":
      return runningReport(work.key);

    case "exited":
      return exitedReport(work.key, answer.exit);

    case "timeout":
      return stoppedReport(work.key);

    case "killed":
      return endedReport(work.key, "cancelled");

    case "missing":
      return forgottenReport(snapshot, work);
  }
}

/** Report each command that has a unit, those of sessions without a start last. */
function commandReports(snapshot: WorkSnapshot, { own, nested }: StartedTree) {
  /** Report one of these commands. */
  function report(work: OwnedWork) {
    return commandReport(snapshot, work);
  }

  return [...own, ...nested, ...unnamedCommands(snapshot)].filter(isCommand).map(report);
}

/** Tell whether a report proves the end of its work. */
function hasExited(report: WorkObservation) {
  return report.process === "exited";
}

/** Return the key of the reported work. */
function keyOf({ key }: WorkObservation) {
  return key;
}

/** Collect the keys of all work whose end is proven. */
function exitedKeys(reports: readonly WorkObservation[]): ReadonlySet<string> {
  return new Set(reports.filter(hasExited).map(keyOf));
}

/** Say whether a session can still do something. */
type SessionState =
  /** The session works, or it waits for work that it started. */
  | "running"
  /** The session does nothing, but something that has to follow is missing. */
  | "unproven"
  /** The session and all of its work are over. */
  | "quiet";

/** Everything that is proven about the ends of started work. */
type ProvenEnds = {
  /** Hold the keys of the commands that ended. */
  readonly commands: ReadonlySet<string>;

  /** Hold the IDs of the child sessions that are quiet. */
  readonly children: ReadonlySet<string>;
};

/** Tell whether the end of started work is proven. */
function hasProvenEnd({ commands, children }: ProvenEnds, { key, kind, native }: StartedWork) {
  return kind === "command" ? commands.has(key) : children.has(native);
}

/** Tell whether a session works or waits. OpenCode continues it after the end of its work. */
function isBusy(
  { active }: WorkSnapshot,
  session: string,
  { started }: WorkHistory,
  ends: ProvenEnds,
) {
  /** Tell whether some work may still go on. */
  function isOpen(work: StartedWork) {
    return !hasProvenEnd(ends, work);
  }

  return active.has(session) || started.some(isOpen);
}

/** Count the results of an ended command. OpenCode returns none after an interrupted call. */
function commandResults({ foreground }: StartedWork) {
  return foreground ? 0 : 1;
}

/** Count the results that ended work returns, or nothing if its history is unknown. */
function expectedResults(snapshot: WorkSnapshot, work: StartedWork) {
  // A child returns one result for each rest, also when its own command continued it.
  return isCommand(work) ? commandResults(work) : historyOf(snapshot, work.native)?.rests;
}

/** Count the results about one piece of work. */
function countResults(results: readonly WorkResult[], work: StartedWork) {
  /** Tell whether a result is about this work. */
  function isAboutWork(result: WorkResult) {
    return isResultOf(result, work);
  }

  return results.filter(isAboutWork).length;
}

/** Tell whether OpenCode still owes a session a result. Any mismatch counts as owed. */
function owesResult(snapshot: WorkSnapshot, { started, results }: WorkHistory) {
  /** Tell whether some work returned more or fewer results than it should. */
  function isUnbalanced(work: StartedWork) {
    return countResults(results, work) !== expectedResults(snapshot, work);
  }

  /** Tell whether the session did not start the work of a result. */
  function isUnexplained(result: WorkResult) {
    /** Tell whether the result is about this work. */
    function explainsResult(work: StartedWork) {
      return isResultOf(result, work);
    }

    return !started.some(explainsResult);
  }

  return started.some(isUnbalanced) || results.some(isUnexplained);
}

/** Tell whether an inactive session still waits for something from OpenCode. */
function isUnsettled(snapshot: WorkSnapshot, history: WorkHistory) {
  return endsPending(history) || owesResult(snapshot, history);
}

/** Decide on the state of one session. The first rule that applies counts. */
function sessionState(snapshot: WorkSnapshot, session: string, ends: ProvenEnds): SessionState {
  const history = snapshot.histories.get(session);

  if (history === undefined) {
    return "unproven";
  }

  if (isBusy(snapshot, session, history, ends)) {
    return "running";
  }

  return isUnsettled(snapshot, history) ? "unproven" : "quiet";
}

/** The state of the prompted session and of each child that it started. */
type SessionStates = {
  /** The state of the prompted session. */
  readonly turn: SessionState;

  /** The state of each child by its session ID. */
  readonly children: ReadonlyMap<string, SessionState>;
};

/** Decide on the state of each child. */
function childStates(
  snapshot: WorkSnapshot,
  { children }: StartedTree,
  commands: ReadonlySet<string>,
) {
  const states = new Map<string, SessionState>();

  // A child of a child has no unit that could carry its end, so its end never counts as proven.
  const ends: ProvenEnds = {
    commands,
    children: new Set(),
  };

  for (const child of children.keys()) {
    states.set(child, sessionState(snapshot, child, ends));
  }

  return states;
}

/** Collect the IDs of the sessions that are quiet. */
function quietSessions(states: ReadonlyMap<string, SessionState>): ReadonlySet<string> {
  const quiet = new Set<string>();

  for (const [session, state] of states) {
    if (state === "quiet") {
      quiet.add(session);
    }
  }

  return quiet;
}

/** Collect the keys of the commands whose end is proven now or was saved earlier. */
function endedCommands(
  { ended }: WorkSnapshot,
  reports: readonly WorkObservation[],
): ReadonlySet<string> {
  // After a restart the service has forgotten a killed command, but its saved end still counts.
  return new Set([...ended, ...exitedKeys(reports)]);
}

/** Decide on the state of each session from the keys of the ended commands. */
function sessionStates(
  snapshot: WorkSnapshot,
  tree: StartedTree,
  commands: ReadonlySet<string>,
): SessionStates {
  const children = childStates(snapshot, tree, commands);

  const turn = sessionState(snapshot, snapshot.session, {
    commands,
    children: quietSessions(children),
  });

  return {
    turn,
    children,
  };
}

/** List the rounds of one session in their order. */
function roundsOf({ histories }: WorkSnapshot, session: string): readonly SessionRound[] {
  return histories.get(session)?.rounds ?? [];
}

/** Report a round of a quiet session. A round that is missing or open proves no end. */
function quietReport(key: string, round?: SessionRound): WorkObservation {
  switch (round?.outcome) {
    case "succeeded":
      return endedReport(key, "succeeded");

    case "failed":
      return endedReport(key, "failed");

    case "interrupted":
      return endedReport(key, "cancelled");

    default:
      return unprovenReport(key);
  }
}

/** Report one round. The state of its session counts before the outcome of the round. */
function roundReport(key: string, state: SessionState, round?: SessionRound): WorkObservation {
  switch (state) {
    case "running":
      return runningReport(key);

    case "unproven":
      return unprovenReport(key);

    case "quiet":
      return quietReport(key, round);
  }
}

/** Report the turn, which is the first round of the prompted session. */
function turnReport(snapshot: WorkSnapshot, { turn }: SessionStates) {
  return roundReport(snapshot.session, turn, roundsOf(snapshot, snapshot.session).at(0));
}

/** One child with all of its starts. */
type ChildStarts = readonly [
  /** Identify the child session. */
  child: string,
  /** The starts of the child in their order. */
  starts: readonly OwnedWork[],
];

/** Report each start of each child. */
function childReports(
  snapshot: WorkSnapshot,
  { children }: StartedTree,
  states: SessionStates,
): readonly WorkObservation[] {
  /** Report all starts of one child. */
  function reportChild([child, starts]: ChildStarts) {
    const state = states.children.get(child) ?? "unproven";

    const rounds = roundsOf(snapshot, child);

    /** Report one start. Each start prompts the child once, so their positions match. */
    function reportStart({ key }: OwnedWork, index: number) {
      return roundReport(key, state, rounds[index]);
    }

    return starts.map(reportStart);
  }

  return [...children].flatMap(reportChild);
}

/** Report started work without a unit under the key of its start. */
function strangeStart({ key }: OwnedWork) {
  return runningReport(key);
}

/** Report each child that a child started. */
function grandchildReports({ nested }: StartedTree) {
  return nested.filter(isChild).map(strangeStart);
}

/** Collect the IDs of all shells and child sessions that somebody started. */
function startedNatives({ own, nested }: StartedTree): ReadonlySet<string> {
  return new Set([...own, ...nested].map(nativeOf));
}

/** Report a running job without a unit under its own ID. */
function strangeJob({ id }: RunningJob) {
  return runningReport(id);
}

/** Report each running job that no call explains. */
function jobReports(snapshot: WorkSnapshot, tree: StartedTree) {
  const natives = startedNatives(tree);

  /** Tell whether a call started the shell or the child of a job. */
  function isExplained({ native }: RunningJob) {
    return native !== undefined && natives.has(native);
  }

  /** Tell whether no call explains a job and its session cannot add one any more. */
  function isStrange(job: RunningJob) {
    // The history of an active session may not hold the call that started the job yet.
    return !canStillExplain(snapshot, job.session) && !isExplained(job);
  }

  return snapshot.jobs.filter(isStrange).map(strangeJob);
}

/** One session below the prompted one and its place. */
type Placement = readonly [
  /** Identify the session. */
  session: string,
  /** Identify the session directly above it. */
  above: string,
];

/** Report a session without a unit under its own ID. */
function strangeSession([session]: Placement) {
  return runningReport(session);
}

/** Report each active session below the prompted one that no history explains. */
function sessionReports(snapshot: WorkSnapshot) {
  const { histories, below, active } = snapshot;

  /** Tell whether a session works that the prompted one did not start. */
  function isWorkingStray(session: string) {
    return active.has(session) && !histories.has(session);
  }

  /** Tell whether such a session works and the session above it cannot name it any more. */
  function isStrange([session, above]: Placement) {
    // The history of an active session may not hold the call that started the session yet.
    return isWorkingStray(session) && !canStillExplain(snapshot, above);
  }

  return [...below].filter(isStrange).map(strangeSession);
}

/** Report each inactive session without a start to which OpenCode still owes a result. */
function owedReports(snapshot: WorkSnapshot, commands: ReadonlySet<string>) {
  /** Tell whether the end of a command is proven. */
  function hasEnded({ key }: OwnedWork) {
    return commands.has(key);
  }

  /** Tell whether a session does nothing and none of its commands can still return a result. */
  function isSettled(session: string) {
    const isActive = snapshot.active.has(session);

    return !isActive && startsOf(snapshot, session).filter(isCommand).every(hasEnded);
  }

  /** Tell whether a settled session lacks a result, which could still wake it. */
  function isOwed(session: string) {
    const history = historyOf(snapshot, session);

    return history !== undefined && isSettled(session) && owesResult(snapshot, history);
  }

  // These sessions have no unit, so each report blocks the attempt.
  return unnamedSessions(snapshot).filter(isOwed).map(unprovenReport);
}

/** Report a round without a unit under the ID of its prompt. */
function strangeRound({ prompt }: SessionRound) {
  return runningReport(prompt);
}

/** Report each round of a child that the prompted session did not start. */
function extraRoundReports(
  snapshot: WorkSnapshot,
  { children }: StartedTree,
): readonly WorkObservation[] {
  /** Report the rounds of one child beyond the number of its starts. */
  function reportExtraRounds([child, starts]: ChildStarts) {
    return roundsOf(snapshot, child).slice(starts.length).map(strangeRound);
  }

  // The history of an active session may not hold the call that started the round yet.
  if (snapshot.active.has(snapshot.session)) {
    return [];
  }

  return [...children].flatMap(reportExtraRounds);
}

/** Report on each unit, and on work without a unit that runs or still lacks a result. */
export function workReports(snapshot: WorkSnapshot): readonly WorkObservation[] {
  const tree = startedTree(snapshot);

  const commands = commandReports(snapshot, tree);

  const ended = endedCommands(snapshot, commands);

  const states = sessionStates(snapshot, tree, ended);

  return [
    turnReport(snapshot, states),
    ...childReports(snapshot, tree, states),
    ...commands,
    ...grandchildReports(tree),
    ...jobReports(snapshot, tree),
    ...sessionReports(snapshot),
    ...extraRoundReports(snapshot, tree),
    ...owedReports(snapshot, ended),
  ];
}

/** Name one attempt and the session that Tessera prompted for it. */
type ObservedWork = {
  /** Identify the attempt. */
  readonly target: Target;

  /** Identify the session. */
  readonly session: string;

  /** Supply the history of the session, which the caller has already checked. */
  readonly history: WorkHistory;

  /** Supply the messages behind this history. */
  readonly messages: readonly unknown[];

  /**
   * Read the history of the session again, filtered as `history` was, because their last entries
   * are compared.
   */
  readonly latestHistory: Effect.Effect<WorkHistory, RuntimeFailure>;

  /** Hold the outcome that the service reports for the whole session. */
  readonly outcome: unknown;
};

/** What one observation found out about an attempt. */
export type ObservedAttempt = {
  /** Say what the attempt may do next. */
  readonly decision: WorkDecision;

  /** Tell whether the cancellation of the attempt is saved. Such an attempt must not go on. */
  readonly cancelled: boolean;

  /** Hold what the service said about the work. */
  readonly snapshot: WorkSnapshot;
};

/** A session together with its messages and the history that they prove. */
type ReadSession = Omit<
  ObservedWork,
  /** A child belongs to the same attempt, so its history needs no target. */
  | "target"
  /** One read of a session needs no way to the next one. */
  | "latestHistory"
  /** Only the end of the prompted session is compared with its reported outcome. */
  | "outcome"
>;

/** Put results that nothing will deliver behind the delivered ones. */
function addResults(history: WorkHistory, parked: readonly WorkResult[]): WorkHistory {
  return {
    ...history,
    results: [...history.results, ...parked],
  };
}

/** Complete the history of a session with the results that an interrupt left in its inbox. */
const completeHistory = Effect.fn(function* (
  reader: WorkReader,
  { session, messages, history }: ReadSession,
) {
  const rest = finalRest(messages);

  // OpenCode delivers every waiting result by itself, except after an interrupt.
  if (rest?.outcome !== "interrupted") {
    return history;
  }

  const parked = parkedResults(rest, yield* reader.inbox(session));

  if (parked === undefined) {
    return yield* uncertain;
  }

  return addResults(history, parked);
});

/** Check the messages of a session. Work in an unreadable history could go unnoticed. */
const checkMessages = Effect.fn(function* (messages: readonly unknown[]) {
  const history = workHistory(messages);

  if (history === undefined) {
    return yield* uncertain;
  }

  return history;
});

/** Check the messages of a session and add the results that wait in its inbox. */
const proveHistory = Effect.fn(function* (
  reader: WorkReader,
  session: string,
  messages: readonly unknown[],
) {
  const history = yield* checkMessages(messages);

  return yield* completeHistory(reader, {
    session,
    messages,
    history,
  });
});

/** Read the history of one child. Its start has already prompted it, so it has a message. */
const readHistory = Effect.fn(function* (reader: WorkReader, session: string) {
  const messages = yield* reader.history(session);

  return yield* proveHistory(reader, session, messages);
});

/** The history of a session without any entry. */
const emptyHistory: WorkHistory = {
  ids: [],
  rounds: [],
  rests: 0,
  started: [],
  results: [],
};

/** Check the messages of a session and return the history that they prove. */
type HistoryCheck = (messages: readonly unknown[]) => Effect.Effect<WorkHistory, RuntimeFailure>;

/**
 * Read the history of a session that can lack its first prompt. A session without any entry has an
 * empty history, and the given check decides about every other one.
 */
const readCheckedHistory = Effect.fn(function* (
  reader: WorkReader,
  session: string,
  check: HistoryCheck,
) {
  const messages = yield* reader.history(session);

  if (messages.length === 0) {
    return emptyHistory;
  }

  return yield* check(messages);
});

/** Read the history of a session without a start, together with the results in its inbox. */
function readStray(reader: WorkReader, session: string) {
  /** Check the messages and add the results that wait in the inbox of this session. */
  function proveMessages(messages: readonly unknown[]) {
    return proveHistory(reader, session, messages);
  }

  return readCheckedHistory(reader, session, proveMessages);
}

/** Name each child of a session once, in the order of the first starts. */
function childSessions({ started }: WorkHistory): ReadonlySet<string> {
  return new Set(started.filter(isChild).map(nativeOf));
}

/** Tell whether every child that the session names is a session directly below it. */
function hasPlacedChildren({ session, history }: ReadSession, below: ReadonlyMap<string, string>) {
  /** Tell whether a child has its place directly below the session. */
  function isPlaced(child: string) {
    return below.get(child) === session;
  }

  return [...childSessions(history)].every(isPlaced);
}

/** Read the sessions below the session. A child with another place could belong to other work. */
const readDescendants = Effect.fn(function* (reader: WorkReader, work: ReadSession) {
  const below = yield* reader.descendants(work.session);

  if (!hasPlacedChildren(work, below)) {
    return yield* uncertain;
  }

  return below;
});

/** Complete the given history of the session and put the history of each child behind it. */
const readHistories = Effect.fn(function* (reader: WorkReader, work: ObservedWork) {
  const completed = yield* completeHistory(reader, work);

  const histories = new Map<string, WorkHistory>([[work.session, completed]]);

  for (const child of childSessions(work.history)) {
    histories.set(child, yield* readHistory(reader, child));
  }

  return histories;
});

/** Read the history of each session below the prompted one that is not among the given ones. */
const readStrays = Effect.fn(function* (
  reader: WorkReader,
  below: ReadonlyMap<string, string>,
  histories: ReadonlyMap<string, WorkHistory>,
) {
  const strays = new Map<string, WorkHistory>();

  for (const session of below.keys()) {
    if (!histories.has(session)) {
      strays.set(session, yield* readStray(reader, session));
    }
  }

  return strays;
});

/** List the work that a session started. */
function startedIn({ started }: WorkHistory) {
  return started;
}

/** Name the shell of each command once, in the order of the histories. */
function startedShells(histories: readonly WorkHistory[]): ReadonlySet<string> {
  return new Set(histories.flatMap(startedIn).filter(isCommand).map(nativeOf));
}

/** Read each command that the sessions started. */
const readCommands = Effect.fn(function* (reader: WorkReader, histories: readonly WorkHistory[]) {
  const commands = new Map<string, CommandReport>();

  for (const shell of startedShells(histories)) {
    commands.set(shell, yield* reader.command(shell));
  }

  return commands;
});

/** Treat a lost read as an unknown outcome. A lost grant is certain and stays as it is. */
function incompleteRead(failure: RuntimeFailure) {
  return failure.reason === "Denied" ? failure : uncertain;
}

/** Read the session and its background work once. The activity comes last. */
function readSnapshot(
  reader: WorkReader,
  work: ObservedWork,
  ended: ReadonlySet<string>,
): Effect.Effect<WorkSnapshot, RuntimeFailure> {
  return Effect.gen(
    /** Read one part after another, because their order is a guarantee. */
    function* readParts() {
      // Read first, so that nothing is read of a session with another place.
      const below = yield* readDescendants(reader, work);

      const histories = yield* readHistories(reader, work);

      const strays = yield* readStrays(reader, below, histories);

      const commands = yield* readCommands(reader, [...histories.values(), ...strays.values()]);

      const jobs = yield* reader.jobs(work.session);

      // Read after the work, so that work that begins during the earlier reads cannot look quiet.
      const active = yield* reader.active;

      return {
        session: work.session,
        histories,
        strays,
        commands,
        jobs,
        below,
        active,
        ended,
      };
    },
  ).pipe(Effect.mapError(incompleteRead));
}

/** Read what is saved about the attempt, or nothing before its first enrollment. */
const readAttempt = Effect.fn(function* (store: WorkStore, target: Target) {
  /** Tell whether an entry describes this attempt. */
  function isWanted({ attemptId }: SavedWork) {
    return attemptId === target.attemptId;
  }

  const attempts = yield* store.read(target);

  return attempts.find(isWanted);
});

/** Read the keys of all units whose end is already saved. */
const readSavedEnds = Effect.fn(function* (store: WorkStore, target: Target) {
  const saved = yield* readAttempt(store, target);

  return exitedKeys(saved?.record.observations ?? []);
});

/** Tell whether a saved unit is a command. Every other unit stands for a session. */
function isCommandUnit({ kind }: WorkUnit) {
  return kind === "command";
}

/** Tell whether a saved unit stands for the prompted session or for one of its children. */
function isSessionUnit(unit: WorkUnit) {
  return !isCommandUnit(unit);
}

/** Return the key of a saved unit. */
function unitKey({ key }: WorkUnit) {
  return key;
}

/** Name the session that a saved unit stands for, or the one that started the command. */
function unitSession({ native }: SavedWork, { key }: WorkUnit) {
  return native.get(key)?.session;
}

/** Collect the prompted session and each of its children that has a saved unit. */
function ownSessions(saved: SavedWork) {
  /** Name the session of one saved unit. */
  function sessionOf(unit: WorkUnit) {
    return unitSession(saved, unit);
  }

  return new Set(saved.record.units.filter(isSessionUnit).map(sessionOf));
}

/** Collect the keys of the saved commands that a session without a start began. */
function strayCommandKeys(saved: SavedWork): ReadonlySet<string> {
  const sessions = ownSessions(saved);

  /** Tell whether neither the prompted session nor one of its children started a command. */
  function isStrayCommand(unit: WorkUnit) {
    return isCommandUnit(unit) && !sessions.has(unitSession(saved, unit));
  }

  return new Set(saved.record.units.filter(isStrayCommand).map(unitKey));
}

/** Keep of a saved record only the units and the reports about work that the attempt started. */
function ownRecord(saved: SavedWork) {
  const { units, observations, cancelled } = saved.record;

  const strayKeys = strayCommandKeys(saved);

  /** Tell whether the attempt itself started the work behind an entry. */
  function isOwn({
    key,
  }:
    /** The saved work. */
    | WorkUnit
    /** What is known about it. */
    | WorkObservation) {
    return !strayKeys.has(key);
  }

  return {
    units: units.filter(isOwn),
    observations: observations.filter(isOwn),
    cancelled,
  };
}

/**
 * Tell whether the saved record alone proves the end of an attempt. The command of a session
 * without a start is left out together with the reports about it. Another client can begin such a
 * command after the end, and it must not turn a finished attempt into a cancelled one. It still
 * holds back the next step. An attempt without a unit has no proven end.
 */
export function provesEnd(saved: SavedWork): boolean {
  const { decision } = decideWork(ownRecord(saved));

  return decision === "advance";
}

/** Tell whether the saved record proves the end of an attempt. This reads nothing from OpenCode. */
export const hasSavedEnd = Effect.fn(function* (store: WorkStore, target: Target) {
  const saved = yield* readAttempt(store, target);

  return saved !== undefined && provesEnd(saved);
});

/** Tell whether a saved unit names its session. */
function isNamed(session: string | undefined): session is string {
  return session !== undefined;
}

/** List the prompted session and its children in the order of their first saved units. */
function namedSessions(saved: SavedWork): readonly string[] {
  return [...ownSessions(saved)].filter(isNamed);
}

/**
 * Name the sessions that an attempt has recorded as its own. This reads nothing from OpenCode.
 * @param store Holds the saved work.
 * @param target Identifies the attempt.
 * @returns The prompted session and each child with a saved unit, each one once and in the order of
 * the units. The list is empty if nothing is saved.
 */
export const recordedSessions = Effect.fn(function* (store: WorkStore, target: Target) {
  const saved = yield* readAttempt(store, target);

  return saved === undefined ? [] : namedSessions(saved);
});

/** Fail with an unknown outcome once the cancellation of an attempt is saved. */
export const requireUncancelled = Effect.fn(function* (store: WorkStore, target: Target) {
  const saved = yield* readAttempt(store, target);

  if (saved?.record.cancelled) {
    return yield* uncertain;
  }
});

/** Enroll each unit. The report about a refused one stays unassociated and blocks the attempt. */
const enrollUnits = Effect.fn(function* (
  store: WorkStore,
  target: Target,
  units: readonly NewWork[],
) {
  for (const unit of units) {
    yield* store.enroll(target, unit, workLimit);
  }
});

/** Save each report and return those that belong to no unit of the attempt. */
const recordReports = Effect.fn(function* (
  store: WorkStore,
  target: Target,
  reports: readonly WorkObservation[],
) {
  const unassociated: WorkObservation[] = [];

  for (const report of reports) {
    const answer = yield* store.record(target, report);

    if (answer === "unassociated") {
      unassociated.push(report);
    }
  }

  return unassociated;
});

/** Decide from the saved record, which keeps proven ends that an older snapshot lacks. */
const decideSavedWork = Effect.fn(function* (
  store: WorkStore,
  target: Target,
  unassociated: readonly WorkObservation[],
) {
  const saved = yield* readAttempt(store, target);

  if (saved === undefined) {
    return yield* uncertain;
  }

  const { units, observations, cancelled } = saved.record;

  const decision = decideWork({
    units,
    observations: [...observations, ...unassociated],
    cancelled,
  });

  return {
    decision,
    cancelled,
  };
});

/** Name the first listed job, because a listed job can still do something. */
function listedJob({ jobs }: WorkSnapshot) {
  return jobs.at(0)?.id;
}

/** Name the first session, out of the prompted one and its children, that has not come to rest. */
function workingSession(snapshot: WorkSnapshot) {
  /** Tell whether a session works or its history was read before its rest. */
  function isWorking(session: string) {
    // Such a session can still name one below it, whose commands have no unit until then.
    return snapshot.active.has(session) || wasReadWorking(snapshot, session);
  }

  return [...snapshot.histories.keys()].find(isWorking);
}

/** Tell whether the messages end with a rest that has the reported outcome. */
function hasConfirmedRest({ messages, outcome }: ObservedWork) {
  const rest = finalRest(messages);

  // Compare no missing rest, because it would match an outcome that is missing as well.
  return rest !== undefined && rest.outcome === outcome;
}

/** Name the prompted session if its messages and its reported outcome prove no common end. */
function unconfirmedSession(work: ObservedWork) {
  return hasConfirmedRest(work) ? undefined : work.session;
}

/** Tell whether a session has a round and the last one has no proven end. */
function lacksEnd(history: WorkHistory) {
  // Only a prompt makes a session work, so one without a round has nothing that could end.
  return history.rounds.length > 0 && endsPending(history);
}

/** Return the ID of the last entry of a history, or nothing if it has no entry. */
function lastEntry({ ids }: WorkHistory) {
  return ids.at(-1);
}

/** Tell whether a session went on between its two reads or its last round has no proven end. */
function isUnended(first: WorkHistory, latest: WorkHistory) {
  // The units come from the first read, so a command that began after it is not accounted for.
  const wentOn = lastEntry(first) !== lastEntry(latest);

  // An interrupted session leaves the active ones a moment before its history shows the rest.
  return wentOn || lacksEnd(latest);
}

/**
 * Read the history of a session below the prompted one once more. Only its entries and its rounds
 * are compared, and no inbox changes them, so this reads none.
 */
function rereadHistory(reader: WorkReader, session: string) {
  return readCheckedHistory(reader, session, checkMessages);
}

/** List every session below the prompted one with its first history, those with a start first. */
function firstReadsBelow({ session, histories, strays }: WorkSnapshot) {
  const firstReads = new Map([...histories, ...strays]);

  // The caller supplies the way to read the prompted session again.
  firstReads.delete(session);

  return firstReads;
}

/** Read these sessions once more and name the first one that is unended. */
const findUnended = Effect.fn(function* (
  reader: WorkReader,
  firstReads: ReadonlyMap<string, WorkHistory>,
) {
  for (const [session, first] of firstReads) {
    const latest = yield* rereadHistory(reader, session);

    if (isUnended(first, latest)) {
      return session;
    }
  }

  return undefined;
});

/** Read the prompted session and those below it once more and name the first unended one. */
const unendedSession = Effect.fn(function* (
  reader: WorkReader,
  work: ObservedWork,
  snapshot: WorkSnapshot,
) {
  // These reads stand after the activity, because an interrupt can end a session between its first
  // read and the activity. It is no longer active then, and its first history misses what it did in
  // the meantime.
  const latest = yield* work.latestHistory;

  if (isUnended(work.history, latest)) {
    return work.session;
  }

  return yield* findUnended(reader, firstReadsBelow(snapshot));
});

/** Name what can still go on although every saved end is proven. The first rule counts. */
function openWork(work: ObservedWork, snapshot: WorkSnapshot) {
  return listedJob(snapshot) ?? workingSession(snapshot) ?? unconfirmedSession(work);
}

/** Name the first session, in the order of the latest read, that the first read did not place. */
function findNewSession({ below }: WorkSnapshot, latest: ReadonlyMap<string, string>) {
  /** Tell whether only the latest read names a session. */
  function isNew(session: string) {
    return !below.has(session);
  }

  return [...latest.keys()].find(isNew);
}

/**
 * Read the sessions below the prompted one once more, and then every history. Name the first new
 * session, or else the first unended one. A new session ends the reads.
 */
const findLaterWork = Effect.fn(function* (
  reader: WorkReader,
  work: ObservedWork,
  snapshot: WorkSnapshot,
) {
  const latest = yield* reader.descendants(work.session);

  const newSession = findNewSession(snapshot, latest);

  // This observation has read nothing of a new session, so only the next one can account for it.
  if (newSession !== undefined) {
    return newSession;
  }

  return yield* unendedSession(reader, work, snapshot);
});

/**
 * Name what keeps an attempt from advancing. The second reads, first of the sessions below and then
 * of the histories, happen only if nothing else does. A lost one leaves the outcome unknown, and a
 * denial stays one.
 */
const findOpenWork = Effect.fn(function* (
  reader: WorkReader,
  work: ObservedWork,
  snapshot: WorkSnapshot,
) {
  const known = openWork(work, snapshot);

  if (known !== undefined) {
    return known;
  }

  return yield* findLaterWork(reader, work, snapshot).pipe(Effect.mapError(incompleteRead));
});

/** Block an attempt until the end of this work is confirmed. */
function blockOn(key: string): WorkDecision {
  return {
    decision: "block",
    key,
    reason: "exit-unproven",
    next: "confirm-exit",
  };
}

/** Hold an attempt that could advance while this observation still shows work. */
const holdAdvance = Effect.fn(function* (
  reader: WorkReader,
  decision: WorkDecision,
  work: ObservedWork,
  snapshot: WorkSnapshot,
) {
  if (decision.decision !== "advance") {
    return decision;
  }

  const key = yield* findOpenWork(reader, work, snapshot);

  return key === undefined ? decision : blockOn(key);
});

/** Observe the background work of one attempt, save what is known and decide what may happen. */
export function observeWork(
  reader: WorkReader,
  store: WorkStore,
  work: ObservedWork,
): Effect.Effect<ObservedAttempt, RuntimeFailure> {
  return Effect.gen(
    /** Save the units before the reports, because a report needs its unit. */
    function* observeOnce() {
      const { target } = work;

      const ended = yield* readSavedEnds(store, target);

      const snapshot = yield* readSnapshot(reader, work, ended);

      yield* enrollUnits(store, target, workUnits(snapshot));

      const unassociated = yield* recordReports(store, target, workReports(snapshot));

      const { decision, cancelled } = yield* decideSavedWork(store, target, unassociated);

      // A saved end is never undone, so only this observation can show that work goes on after it.
      const heldDecision = yield* holdAdvance(reader, decision, work, snapshot);

      return {
        decision: heldDecision,
        cancelled,
        snapshot,
      };
    },
  );
}
