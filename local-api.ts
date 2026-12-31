import {
  Cause,
  Data,
  Effect,
  Layer,
  Option,
  type Result,
  Schema as S,
  type Scope,
  Struct,
} from "effect";
import { SqlClient } from "effect/sql";
import type {
  Answer,
  AnswerFailure,
  AnswerReceipt,
  Artifact,
  CiReceipt,
  CiSelection,
  CiStart,
  CommandFailure,
  Control,
  Decision,
  Failure,
  InputFile,
  IssueRuns,
  IssueSelection,
  RunSource,
  Selection,
  SourceRemoval,
  Start,
  TriggerRefresh,
  TriggerSelection,
} from "./api/operations.ts";
import { Operations, Plan } from "./api/operations.ts";
import { Blocked, type Key, LaunchInput, type Run, type Ticket } from "./core/guided.ts";
import { fitsTotalSize, type InputFacts, parseReference } from "./core/input.ts";
import { commandDigest } from "./digest.ts";
import type { RunKey, Snapshot } from "./events/progress.ts";
import { snapshot, subscribe } from "./events/subscription.ts";
import {
  actGuided,
  confirmStanding,
  deniesIssue,
  deniesRepository,
  findRunSource,
  type GuidedHost,
  readGuided,
  reconcileCancellation,
  refusedStanding,
  startGuided,
} from "./guided.ts";
import {
  actionOf,
  type ClientSession,
  type Command,
  createSessionAccess,
  decodeCommand,
  profileRevoked,
  type Query,
  sameCaller,
  type SessionAccess,
} from "./local-access.ts";
import { previewWorkflow, readWorkflows, startWorkflow } from "./local-ci.ts";
import { answerPending, listPending } from "./local-decisions.ts";
import { progressSource } from "./local-progress.ts";
import { readTriggers, refreshObject, serveInbox, type TriggerWorker } from "./local-triggers.ts";
import { plan, planIssue, publicSettings, type ShownIssue, status } from "./local-views.ts";
import { detectInputType, type InputProblem, inspectInput } from "./memory/input-file.ts";
import {
  type IssueBrief,
  type IssueRefusal,
  type IssueSource,
  issueTarget,
  type SavedIssue,
} from "./memory/repository-issue.ts";
import type { Reading } from "./memory/task-brief.ts";
import {
  type IssueStanding,
  type IssueVerdict,
  judgeIssueStep,
} from "./orchestration/issue-start.ts";
import { type Approval, currentDenial } from "./policies/approval.ts";
import { scopeFor } from "./state/guided-journal.ts";
import { disclosure, loadGuided, RecordedDenial } from "./state/postgres-guided.ts";
import { readArtifact, storeArtifact } from "./state/postgres-artifacts.ts";
import {
  type AcceptedContent,
  auditCommandGrant,
  auditInputImport,
  auditRead,
  auditSourceRemoval,
  denyAnswer,
  denyCiStart,
  denyCommand,
  denySourceRemoval,
  type Previous,
  priorCommand,
  replayOutcome,
  submitOnce,
} from "./state/postgres-commands.ts";
import {
  listIssueRuns,
  loadRunSource,
  loadRunStart,
  recordRunSource,
  type RunSourceRefused,
} from "./state/postgres-issues.ts";
import { removeRunSource } from "./state/postgres-source-removal.ts";
import { checkStartAccess } from "./state/postgres.ts";

export type { ClientSession } from "./local-access.ts";

const denied = {
  _tag: "Denied",
} as const;

const missing = {
  _tag: "Missing",
} as const;

const unavailable = {
  _tag: "Unavailable",
} as const;

/** Hide internal configuration, journal and audit errors from the caller. */
function serviceFailure() {
  return unavailable;
}

/** The host supplies the plan and approver; only the client supplies the command and its inputs. */
const Settings = S.Struct({
  /** Retain the launch schema's validation for all trusted settings. */
  ...Struct.omit(LaunchInput.fields, ["command", "inputs"]),
  /** Require a reachable approver before any launch is recorded. */
  approverId: Plan.fields.approverId,
});

/** Reject fields that could replace the authenticated command. */
const decodeSettings = S.decodeUnknownEffect(Settings, {
  onExcessProperty: "error",
});

/** A requested profile must match exactly, even if the host offers a fallback. */
function wrongProfile(
  requested:
    /** Require this exact profile. */
    | string
    /** Use the selected profile without an explicit override. */
    | undefined,
  actual: string,
) {
  return requested !== undefined && requested !== actual;
}

/** Resolve and validate the trusted inputs shared by preview and execution. */
const settings = Effect.fn(function* (session: ClientSession, selection: typeof Selection.Type) {
  const input = yield* session.prepare(selection);
  if (input === undefined) {
    return yield* Effect.fail(missing);
  }

  const result = yield* decodeSettings(input).pipe(Effect.mapError(serviceFailure));
  if (wrongProfile(selection.profile, result.snapshot.name)) {
    return yield* Effect.fail(missing);
  }

  return result;
});

/** Private read failure projected to the small set of public outcomes. */
type ReadError = {
  /** Identify artifact and guided failures without retaining diagnostics. */
  _tag: string;
  /** Present on a guided refusal, including missing or stale tickets. */
  reason?: unknown;
};

/** A missing version cannot distinguish a stale ticket from an invalid one. */
function unknownVersion(reason: unknown) {
  return reason === "Stale" || reason === "Invalid";
}

/** Conceal artifact existence while preserving an explicit host denial. */
function readFailure(error: ReadError): Failure {
  if (error._tag === "EvidenceUnavailable") {
    return missing;
  }

  if (error._tag !== "GuidedBlocked") {
    return unavailable;
  }

  if (error.reason === "Denied") {
    return denied;
  }

  return unknownVersion(error.reason) ? missing : unavailable;
}

/** Identify the resource in an authorized audit without copying the response. */
function readTarget({ input }: Query) {
  if ("taskId" in input) {
    return input.taskId;
  }

  if ("ownerId" in input) {
    return `${input.ownerId}:${input.digest}`;
  }

  // The reference holds only a configured alias and a number, never a text of the issue.
  if ("issue" in input) {
    return input.issue;
  }

  // Both parts passed the schema of the request, so they hold no free text.
  if ("object" in input) {
    return `${input.repository}:${input.object}`;
  }

  // Only the state of the triggers names nothing but its project.
  if (!("runId" in input)) {
    return "triggers";
  }

  return `${input.runId}:${input.executionId}`;
}

/** Name the reads whose absence the audit does not record as an authorized answer. */
const unreportedAbsences: ReadonlySet<Query["operation"]> = new Set([
  "artifact",
  "triggerState",
  "triggerRefresh",
]);

/** Only the other resources distinguish authorized absence in the audit. */
function mayReportAbsence(query: Query, failure: Failure) {
  return failure._tag === "Missing" && !unreportedAbsences.has(query.operation);
}

/** Keep an absent artifact indistinguishable from a hidden one. */
function readReason(query: Query, failure: Failure) {
  if (failure._tag === "Denied") {
    return "forbidden";
  }

  if (mayReportAbsence(query, failure)) {
    return "allow";
  }

  return "unavailable";
}

/** Read against the caller's connection, after an initial grant and before its final check. */
type Load<A> = Effect.Effect<A, Failure, SqlClient.SqlClient>;

/** Losing access during a lookup must hide the result even when the lookup failed. */
const guardedRead = Effect.fn(function* <A>(access: SessionAccess, query: Query, load: Load<A>) {
  if (!access.allowed(query)) {
    return yield* Effect.fail(denied);
  }

  const result = yield* Effect.result(load);
  if (!access.canRead(query)) {
    return yield* Effect.fail(denied);
  }

  return yield* Effect.fromResult(result);
});

/** Attribute one read decision to the session, hiding storage errors from the caller. */
function recordRead(access: SessionAccess, query: Query, reason: Parameters<typeof auditRead>[3]) {
  return auditRead(access.session, query.operation, readTarget(query), reason).pipe(
    Effect.mapError(serviceFailure),
  );
}

/** The audit insert may have waited past the grant, so record a refusal and withhold the result. */
const confirmRead = Effect.fn(function* (access: SessionAccess, query: Query) {
  if (access.canRead(query)) {
    return;
  }

  yield* recordRead(access, query, "forbidden");

  return yield* Effect.fail(denied);
});

/** Record the host's decision before releasing any response, including a refusal. */
const read = Effect.fn(function* <A>(access: SessionAccess, query: Query, load: Load<A>) {
  const result = yield* Effect.result(guardedRead(access, query, load));

  const reason = result._tag === "Success" ? "allow" : readReason(query, result.failure);

  yield* recordRead(access, query, reason);

  // A refusal discloses nothing. Every other outcome, including absence, needs a current grant.
  if (reason !== "forbidden") {
    yield* confirmRead(access, query);
  }

  return yield* Effect.fromResult(result);
});

/** Translate private guided read failures at the public API boundary. */
function loadExecution(session: ClientSession, input: Key) {
  return readGuided(session.guided, input).pipe(Effect.mapError(readFailure));
}

/** Keep the coordinates of an execution alone, because its lookup refuses any other field. */
function executionKey({ projectId, runId, executionId }: Key): Key {
  return {
    projectId,
    runId,
    executionId,
  };
}

/** Do CI work for an execution that exists and that the caller may read. */
function forExecution<A>(access: SessionAccess, input: Key, work: Load<A>): Load<A> {
  const key = executionKey(input);

  return Effect.gen(
    /** Check the execution first, because a hidden one must not cause a request to a host. */
    function* checkThenWork() {
      if (!access.canReadExecution(key)) {
        return yield* Effect.fail(denied);
      }

      yield* loadExecution(access.session, key);

      return yield* work;
    },
  );
}

/** Record that a session may not start a workflow or see its receipt, then refuse. */
function refuseCiStart(
  { session }: SessionAccess,
  { requestId }: typeof CiStart.Type,
): Load<never> {
  return denyCiStart(session, requestId, "forbidden").pipe(
    Effect.mapError(serviceFailure),
    Effect.andThen(Effect.fail(denied)),
  );
}

/**
 * Start a workflow under a grant that is current before and after the work. A grant that ends in
 * between hides the receipt, but the stored operation stays and the same request returns it later.
 */
function submitCiStart(
  access: SessionAccess,
  input: typeof CiStart.Type,
): Load<typeof CiReceipt.Type> {
  /** Ask for the grant of the session and the read of the execution now. */
  function isPermitted() {
    return access.canRead({
      operation: "ciStart",
      input,
    });
  }

  return Effect.gen(
    /** Check, start and check again. */
    function* startBetweenChecks() {
      if (!isPermitted()) {
        return yield* refuseCiStart(access, input);
      }

      const work = forExecution(access, input, startWorkflow(access.session, input));

      const result = yield* Effect.result(work);

      // Losing access must hide a failure as well, because it also tells about the execution.
      if (!isPermitted()) {
        return yield* refuseCiStart(access, input);
      }

      return yield* Effect.fromResult(result);
    },
  );
}

/** Give a caller without access the same answer as for an execution that does not exist. */
function hideDenial(failure: Failure): Failure {
  return failure._tag === "Denied" ? missing : failure;
}

/** Record that a session may not reply or see its receipt, then hide that the decision exists. */
function refuseAnswer({ session }: SessionAccess, { requestId }: typeof Answer.Type): Load<never> {
  return denyAnswer(session, requestId, "forbidden").pipe(
    Effect.mapError(serviceFailure),
    Effect.andThen(Effect.fail(missing)),
  );
}

/** Ask for a grant of either kind. Only the stored decision tells which one the reply needs. */
function mayAnswer(access: SessionAccess, input: typeof Answer.Type) {
  const target = {
    ...executionKey(input),
    decisionId: input.decisionId,
  };

  const mayAnswerQuestion = access.canRead({
    operation: "answerQuestion",
    input: target,
  });

  const mayAnswerPermission = access.canRead({
    operation: "answerPermission",
    input: target,
  });

  return mayAnswerQuestion || mayAnswerPermission;
}

/** Reply on the caller's connection, and fail with the reason if the reply was not sent. */
type AnswerWork = Effect.Effect<typeof AnswerReceipt.Type, AnswerFailure, SqlClient.SqlClient>;

/**
 * Reply to a native request under a grant that is current before and after the work. A grant that
 * ends in between hides the receipt, but a sent reply stays and the same request returns it later.
 */
function submitAnswer(access: SessionAccess, input: typeof Answer.Type): AnswerWork {
  return Effect.gen(
    /** Check, reply and check again. */
    function* answerBetweenChecks() {
      if (!mayAnswer(access, input)) {
        return yield* refuseAnswer(access, input);
      }

      const result = yield* Effect.result(answerPending(access.session, input));

      // The work itself checks the grant for the kind of the stored request.
      const isDenied = result._tag === "Failure" && result.failure._tag === "Denied";

      // Losing access must hide a failure as well, because it also tells about the decision.
      const isHidden = isDenied || !mayAnswer(access, input);

      if (isHidden) {
        return yield* refuseAnswer(access, input);
      }

      return yield* Effect.fromResult(result);
    },
  );
}

/** Keep an imported file for at least 30 days, so that a start can still refer to it: in seconds. */
const importRetention = 2_592_000;

/** Record that a session may not import a file, then refuse without a word about the file. */
function refuseImport({ session }: SessionAccess): Load<never> {
  return auditInputImport(session).pipe(
    Effect.mapError(serviceFailure),
    Effect.andThen(Effect.fail(denied)),
  );
}

/** Name the problem of an unusable file and nothing else. */
function fileRefusal(problem: InputProblem) {
  return {
    input: problem,
  };
}

/**
 * Store a file and its audit entry inside the transaction of the caller.
 * @param session Session whose actor will own the file.
 * @param bytes Content that passed the inspection.
 * @param isPermitted Asks for the grant again, because the wait for the connection can outlast it.
 * @returns The reference of the file, or nothing if the grant ended. Then nothing is stored.
 */
const storeInput = Effect.fn(function* (
  session: ClientSession,
  bytes: Uint8Array,
  isPermitted: () => boolean,
) {
  if (!isPermitted()) {
    return undefined;
  }

  const reference = yield* storeArtifact(session, bytes, importRetention);

  yield* auditInputImport(session, reference.digest);

  return reference;
});

/** Import a file under a grant that is current before the inspection and before the write. */
const submitImport = Effect.fn(function* (
  access: SessionAccess,
  { projectId, type, bytes }: InputFile,
) {
  const sql = yield* SqlClient.SqlClient;

  /** Ask for the grant of the session now. The guided host has no say about a file. */
  function isPermitted() {
    return access.allowed({
      operation: "importInput",
      input: {
        projectId,
      },
    });
  }

  // The problem of a file must not tell a caller without the grant anything.
  if (!isPermitted()) {
    return yield* refuseImport(access);
  }

  const facts = yield* Effect.fromResult(inspectInput(bytes, type)).pipe(
    Effect.mapError(fileRefusal),
  );

  const stored = yield* sql
    .withTransaction(storeInput(access.session, bytes, isPermitted))
    .pipe(Effect.mapError(serviceFailure));
  if (!stored) {
    return yield* refuseImport(access);
  }

  return {
    ownerId: stored.ownerId,
    digest: stored.digest,
    type: facts.type,
    size: facts.size,
  };
});

/** The reference is malformed, or the number belongs to another object. */
function namesNoIssue({ _tag, reason }: ReadError) {
  return _tag === "ReferenceRejected" || reason === "NotAnIssue";
}

/**
 * Report a refused reference without its cause, which could describe the repository or its host. A
 * restricted issue is `unavailable` like a number that does not exist, so that no answer tells
 * which numbers are hidden.
 */
function referenceFailure(error: IssueRefusal) {
  if (deniesRepository(error)) {
    return denied;
  }

  return namesNoIssue(error) ? missing : unavailable;
}

/**
 * Report a refused check of a stored issue. The caller already knows the run, so a restricted issue
 * is `denied` like a lost access. Nothing is `missing`, because the issue existed at its capture.
 */
function storedIssueFailure(error: IssueRefusal) {
  return deniesIssue(error) ? denied : unavailable;
}

/** Choose the public answer to a refusal, for a reference or for a stored issue. */
type IssueProjection = typeof referenceFailure;

/** Open the issue source of the authenticated caller. A host without one serves no issue. */
function openIssues({
  guided,
  projectId,
  actorId,
}: ClientSession): Effect.Effect<IssueSource, typeof unavailable> {
  const issues = guided.issues?.({
    projectId,
    actorId,
  });

  return issues ? Effect.succeed(issues) : Effect.fail(unavailable);
}

/** Analyze a captured issue, or return nothing without an issue host or a review that fits. */
function findBrief(session: ClientSession, source: SavedIssue) {
  /** Apply the trusted review that the host holds. This sends no request. */
  function analyze(issues: IssueSource) {
    return Effect.fromResult(issues.brief(source));
  }

  return openIssues(session).pipe(
    Effect.flatMap(analyze),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
}

/** Withhold an issue whose text was removed on request. A damaged record still fails. */
function withholdRemoved(
  error: RunSourceRefused,
): Effect.Effect<Extract<ShownIssue, string>, RunSourceRefused> {
  return error.reason === "Removed" ? Effect.succeed("withheld") : Effect.fail(error);
}

/**
 * Load the captured issue of a run in the form that its plan shows, or nothing without one. The rest
 * of a plan does not need the text, so a removed text withholds the issue alone.
 */
const loadPlannedIssue = Effect.fn(function* (session: ClientSession, input: Key) {
  const stored = yield* findRunSource(input).pipe(
    Effect.catchTag("RunSourceRefused", withholdRemoved),
    Effect.mapError(serviceFailure),
  );
  if (!stored) {
    return undefined;
  }

  if (stored === "withheld") {
    return stored;
  }

  const { source, digest } = stored;

  const brief = yield* findBrief(session, source);

  return {
    view: planIssue(source, brief),
    source,
    digest,
  };
});

/** The issue of a plan as it may be shown, beside the record that its release checks. */
type PlannedIssue = Exclude<
  NonNullable<Effect.Success<ReturnType<typeof loadPlannedIssue>>>,
  /** A removed text leaves no record that could be checked. */
  string
>;

/** Load the committed run and the issue it rests on. The access to the issue is not checked yet. */
const loadPlan = Effect.fn(function* (session: ClientSession, input: Key) {
  const run = yield* loadExecution(session, input);

  const issue = yield* loadPlannedIssue(session, input);

  return {
    run,
    issue,
  };
});

/** A committed run with its captured issue, which is absent if the start named none. */
type LoadedPlan = Effect.Success<ReturnType<typeof loadPlan>>;

/** The run started without an issue, or the text of its issue was removed on request. */
function hasNoText(reason: unknown) {
  return reason === "Absent" || reason === "Removed";
}

/** Report a source without a text as missing, and hide every other storage failure. */
function sourceFailure(error: ReadError): Failure {
  return hasNoText(error.reason) ? missing : unavailable;
}

/** Tell a claim from a question and from background. */
function isClaim(entry: Reading) {
  return "topic" in entry;
}

/** The public form of a captured issue. */
type SourceView = typeof RunSource.Type;

/** Show the analysis beside the stored quotes that it cites. */
function briefView({ statements }: SavedIssue, brief: IssueBrief): SourceView["brief"] {
  const { requirements, constraints, exclusions, examples, dependencies } = brief;

  return {
    ...brief,
    statements,
    requirements: requirements.filter(isClaim),
    constraints: constraints.filter(isClaim),
    exclusions: exclusions.filter(isClaim),
    examples: examples.filter(isClaim),
    dependencies: dependencies.filter(isClaim),
  };
}

/** The captured issue of an execution together with its start, as the journal holds them. */
type StoredSource = Effect.Success<ReturnType<typeof loadRunSource>>;

/**
 * Leave out the saved binding, which only a later read of the same target needs. An approver can
 * send the digest back, so that the approval counts only for the record shown here.
 */
function sourceView(
  { source, digest, actorId, requestId, profile }: StoredSource,
  current: boolean,
  brief: IssueBrief,
): SourceView {
  const { binding, issue, contentVersion, observedAt } = source;

  const { installation, repositoryId } = issueTarget(binding, issue.number);

  return {
    start: {
      actorId,
      requestId,
      profile,
    },
    issue: {
      installation,
      repositoryId,
      ...issue,
    },
    version: contentVersion,
    sourceDigest: digest,
    observedAt,
    current,
    brief: briefView(source, brief),
  };
}

/** A captured issue as it is shown, beside the record that its release checks. */
type LoadedSource = {
  /** The public form, which omits the saved binding. */
  readonly view: SourceView;

  /** The stored record, which never leaves the server. */
  readonly source: SavedIssue;

  /** The digest of its bytes, because the store can hold another record or no text by then. */
  readonly digest: string;
};

/** Load a captured issue and compare it with its host under the caller's present access. */
const loadSource = Effect.fn(function* (access: SessionAccess, input: Key) {
  // A hidden execution must not cause a request to the host of its issue.
  if (!access.canReadExecution(input)) {
    return yield* Effect.fail(denied);
  }

  const stored = yield* loadRunSource(input).pipe(Effect.mapError(sourceFailure));

  const issues = yield* openIssues(access.session);

  const { current } = yield* issues
    .recheck(stored.source)
    .pipe(Effect.mapError(storedIssueFailure));

  const brief = yield* Effect.fromResult(issues.brief(stored.source)).pipe(
    Effect.mapError(serviceFailure),
  );

  return {
    view: sourceView(stored, current, brief),
    source: stored.source,
    digest: stored.digest,
  };
});

/** The record behind a shown issue, which its release checks. */
type ShownRecord = Omit<
  LoadedSource,
  /** The public form differs between the source and the plan of a run. */
  "view"
>;

/**
 * Verify that the caller may still read a captured issue, and then that the store still holds the
 * shown record. Its content is not compared with the host. A removed text is missing, and another
 * record is unavailable.
 */
const verifyShownRecord = Effect.fn(function* (
  session: ClientSession,
  input: Key,
  { source, digest }: ShownRecord,
) {
  const issues = yield* openIssues(session);

  yield* issues.confirm(source).pipe(Effect.mapError(storedIssueFailure));

  // Ask the store last, because the text can be removed while the issue host answers.
  const stored = yield* loadRunSource(input).pipe(Effect.mapError(sourceFailure));

  if (stored.digest !== digest) {
    return yield* Effect.fail(unavailable);
  }
});

/** Name a refused release in the audit. A check without an answer is no denial. */
function releaseReason({ _tag }: Failure) {
  return _tag === "Denied" ? "forbidden" : "unavailable";
}

/**
 * Verify the access to an issue after the audit, which may have waited past the first check. The
 * audit already holds an allowed read, so a refusal is recorded too.
 */
const confirmAfterAudit = Effect.fn(function* <A>(
  access: SessionAccess,
  query: Query,
  verification: Load<A>,
) {
  // The read grant is asked again after the answer of the issue host.
  const result = yield* Effect.result(guardedRead(access, query, verification));
  if (result._tag === "Failure") {
    yield* recordRead(access, query, releaseReason(result.failure));
  }

  return yield* Effect.fromResult(result);
});

/** Select the reads of the plan, the status and the source of one execution. */
type ExecutionQuery = Extract<
  Query,
  {
    /** Select the reads that ask the guided host as well. */
    operation:
      /** Select the frozen plan. */
      | "plan"
      /** Select the current status. */
      | "status"
      /** Select the captured issue. */
      | "runSource";
  }
>;

/** Release the source of a run while the caller may read its issue and its text is still stored. */
const releaseSource = Effect.fn(function* (
  access: SessionAccess,
  query: ExecutionQuery,
  loaded: LoadedSource,
) {
  const verification = verifyShownRecord(access.session, query.input, loaded);

  yield* confirmAfterAudit(access, query, verification);

  return loaded.view;
});

/** Show the issue of a plan once its record is verified, and withhold it in every other case. */
function confirmPlannedIssue(session: ClientSession, input: Key, issue: PlannedIssue) {
  /** Hide the cause as well. The rest of the plan does not depend on the issue. */
  function withhold(): ShownIssue {
    return "withheld";
  }

  /** Name the issue. */
  function show() {
    return issue.view;
  }

  return verifyShownRecord(session, input, issue).pipe(
    Effect.match({
      onFailure: withhold,
      onSuccess: show,
    }),
  );
}

/** Release a plan after its audit. A run without an issue or without its text asks nobody. */
const releasePlan = Effect.fn(function* (
  access: SessionAccess,
  query: ExecutionQuery,
  { run, issue }: LoadedPlan,
) {
  if (!issue) {
    return plan(run);
  }

  // The text is removed, so the issue host has no record to confirm.
  if (issue === "withheld") {
    return plan(run, issue);
  }

  const confirmation = confirmPlannedIssue(access.session, query.input, issue);

  // Only a lost read grant refuses the whole plan.
  const shown = yield* confirmAfterAudit(access, query, confirmation);

  return plan(run, shown);
});

/** Record that a session may not remove a captured text, then refuse without naming the run. */
function refuseRemoval({ session }: SessionAccess): Load<never> {
  return denySourceRemoval(session).pipe(
    Effect.mapError(serviceFailure),
    Effect.andThen(Effect.fail(denied)),
  );
}

/** A validated request together with the actor of its session, as the store takes it. */
type Removal = Parameters<typeof removeRunSource>[0];

/** The grant ended before the commit. This failure undoes the removal and its audit entry. */
class LostRemovalGrant extends Data.TaggedError("LostRemovalGrant") {}

/** Name the audit entry of a refusal, or nothing for a failure that says nothing about the run. */
function refusalEvent(error: Effect.Error<ReturnType<typeof removeRunSource>>) {
  if (error._tag === "RequestConflict") {
    return "conflict";
  }

  if (error._tag !== "RunSourceRefused") {
    return undefined;
  }

  // A removal accepts a damaged text, so it is refused as damaged only if the record is missing.
  if (error.reason === "Damaged") {
    return "lost";
  }

  return error.reason === "Absent" ? "absent" : undefined;
}

/**
 * Remove a captured text inside the transaction of the caller, then ask for the grant again.
 * @param removal Request to remove the text of one execution.
 * @param isPermitted Asks for the grant again, because the audit entry can wait past it.
 * @returns The receipt or a failure of the store as data, because a failure here would also undo
 * the audit entry of a refusal. Only two cases fail: a lost grant, so that the rollback puts the
 * text back, and an audit entry of a refusal that could not be written.
 */
const removeUnderGrant = Effect.fn(function* (removal: Removal, isPermitted: () => boolean) {
  const result = yield* Effect.result(removeRunSource(removal));

  // The store audits a receipt itself. Its rollback would take the entry of a refusal along.
  const event = result._tag === "Failure" ? refusalEvent(result.failure) : undefined;
  if (event) {
    yield* auditSourceRemoval(removal, event);
  }

  if (!isPermitted()) {
    return yield* new LostRemovalGrant();
  }

  return result;
});

/** Commit a removal or the audit entry of its refusal, and only then fail with the refusal. */
const commitRemoval = Effect.fn(function* (removal: Removal, isPermitted: () => boolean) {
  const sql = yield* SqlClient.SqlClient;

  const result = yield* sql.withTransaction(removeUnderGrant(removal, isPermitted));

  return yield* Effect.fromResult(result);
});

/**
 * Report a lost grant as denied, another request as a conflict and a run without an issue as
 * missing. Every other failure is hidden.
 */
function removalFailure(error: Effect.Error<ReturnType<typeof commitRemoval>>): CommandFailure {
  if (error._tag === "LostRemovalGrant") {
    return denied;
  }

  return error._tag === "RequestConflict" ? conflictFailure("request") : sourceFailure(error);
}

/**
 * Remove a captured text under a grant that is current before the lookup, after the audit and after
 * the commit. A grant that ends during the commit hides the answer, but the removal stays and the
 * same request returns its receipt later.
 */
const submitRemoval = Effect.fn(function* (
  access: SessionAccess,
  input: typeof SourceRemoval.Type,
) {
  /** Ask for the grant of the session and the read of the execution now. */
  function isPermitted() {
    return access.canRead({
      operation: "removeSource",
      input: executionKey(input),
    });
  }

  // Whether a run exists must not show in the answer to a caller without the grant.
  if (!isPermitted()) {
    return yield* refuseRemoval(access);
  }

  const removal = {
    ...input,
    actorId: access.session.actorId,
  };

  const result = yield* commitRemoval(removal, isPermitted).pipe(
    Effect.mapError(removalFailure),
    Effect.result,
  );

  // The grant ended before the commit, and the rollback is complete.
  const isDenied = result._tag === "Failure" && result.failure._tag === "Denied";

  // Losing access must hide a failure as well, because it also tells about the run.
  const isHidden = isDenied || !isPermitted();
  if (isHidden) {
    return yield* refuseRemoval(access);
  }

  const receipt = yield* Effect.fromResult(result);

  // The store returns plain strings. The request holds the same identifiers in checked form.
  return {
    ...receipt,
    runId: input.runId,
    executionId: input.executionId,
  };
});

/** Name one run of an issue together with the command that started it. */
const loadListedRun = Effect.fn(function* (key: Key) {
  const start = yield* loadRunStart(key);

  const { runId, executionId } = key;

  return {
    runId,
    executionId,
    ...start,
  };
});

/** Load the runs whose status the caller may read, in the given order. */
function loadVisibleRuns(access: SessionAccess, keys: readonly Key[]) {
  // A damaged record of a hidden run must not fail the list and so reveal that the run exists.
  return Effect.forEach(keys.filter(access.canSeeRun), loadListedRun);
}

/** Verify the repository of a reference and name its issue, which may not exist. */
const locateTarget = Effect.fn(function* (session: ClientSession, reference: string) {
  const issues = yield* openIssues(session);

  return yield* issues.locate(reference).pipe(Effect.mapError(referenceFailure));
});

/** Verify the repository of a reference, then load the runs of the issue that are not hidden. */
const loadIssueRuns = Effect.fn(function* (
  access: SessionAccess,
  { projectId, issue }: typeof IssueSelection.Type,
) {
  const target = yield* locateTarget(access.session, issue);

  const keys = yield* listIssueRuns(projectId, target).pipe(Effect.mapError(serviceFailure));

  const runs = yield* loadVisibleRuns(access, keys).pipe(Effect.mapError(serviceFailure));

  return {
    issue: target,
    runs,
  };
});

/** The public list of the runs of one issue. */
type RunList = typeof IssueRuns.Type;

/** Leave out the executions whose status the caller may not read now. */
function visibleRuns(access: SessionAccess, projectId: Key["projectId"], list: RunList): RunList {
  /** Ask about one listed execution. */
  function isVisible({ runId, executionId }: RunList["runs"][number]) {
    return access.canSeeRun({
      projectId,
      runId,
      executionId,
    });
  }

  return {
    ...list,
    runs: list.runs.filter(isVisible),
  };
}

/** A read of the runs of one issue. */
type IssueRunsQuery = Extract<
  Query,
  {
    /** Select the list of runs. */
    operation: "issueRuns";
  }
>;

/** The issue that a list belongs to. */
type ListedIssue = RunList["issue"];

/** Tell whether two answers about a reference name the same issue. */
function isSameIssue(listed: ListedIssue, located: ListedIssue) {
  return (
    listed.installation === located.installation &&
    listed.repositoryId === located.repositoryId &&
    listed.number === located.number
  );
}

/** Verify the repository of a reference again, and that the reference still names the same issue. */
const confirmTarget = Effect.fn(function* (
  session: ClientSession,
  reference: string,
  listed: ListedIssue,
) {
  const located = yield* locateTarget(session, reference);

  // The alias can lead to another repository now, whose access says nothing about the listed runs.
  if (!isSameIssue(listed, located)) {
    return yield* Effect.fail(unavailable);
  }
});

/** Release a list while the caller may still read the repository of its issue. */
const releaseIssueRuns = Effect.fn(function* (
  access: SessionAccess,
  query: IssueRunsQuery,
  list: RunList,
) {
  const { projectId, issue } = query.input;

  yield* confirmAfterAudit(access, query, confirmTarget(access.session, issue, list.issue));

  // Ask about each run last, because the audit and the issue host may have waited past an answer.
  return visibleRuns(access, projectId, list);
});

/** Fail closed on internal command errors other than a missing selection. */
function commandFailure(error: {
  /** Public failure discriminator supplied by the command boundary. */
  _tag: string;
}): Failure {
  return error._tag === "Missing" ? missing : unavailable;
}

/** Attribute the denial to the authenticated session, naming the plan only once its scope is known. */
function refuse(access: SessionAccess, input: Command, reason: string, scope?: Approval["scope"]) {
  return denyCommand(access.session, input.requestId, actionOf(input), reason, scope);
}

/** Distinguish the preliminary grant from a journal-only disclosure that requires its own audit. */
type Purpose =
  /** Permit a later disclosure check against a guided plan. */
  | "preflight"
  /** Audit the conflict here because the journal has no plan. */
  | "journalConflict";

/** Take the command of the journal. An absent key stays absent, so that no digest changes. */
function journalCommand(input: typeof Start.Type) {
  return Struct.omit(input, ["profile", "issue", "inputs"]);
}

/** Reevaluate the live session and, for starts, the grant on the selected task. */
const authorize = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  purpose: Purpose = "preflight",
) {
  if (!access.canSubmit(input)) {
    return yield* refuse(access, input, "forbidden");
  }

  if ("action" in input) {
    return true;
  }

  return yield* checkStartAccess(journalCommand(input), access.bindHost(input).authorize, purpose);
});

/** A start that names the issue to work on. */
type IssueStart = typeof Start.Type & {
  /** The requested reference, which only a configured alias can satisfy. */
  readonly issue: string;
};

/** Every other command proceeds without an issue host. */
function namesIssue(input: Command): input is IssueStart {
  return "issue" in input && input.issue !== undefined;
}

/**
 * The issue of the run changed after its capture, its brief has an open item, or the approval names
 * a record that the run does not hold.
 */
const sourceConflict = {
  conflict: "source",
} as const;

/** The stored issue of a run, named by the digest of its bytes and not only by its version. */
type JudgedSource = Pick<
  StoredSource,
  /** The captured issue that the host and the review were asked about. */
  | "source"
  /** The digest that the store holds and has verified. */
  | "digest"
>;

/** What the preparation of a command hands to its transaction and to its release. */
type Prepared = {
  /** The issue captured for a new run. */
  readonly captured?: SavedIssue;
  /** The issue to confirm again before a receipt of a new start or of a repeat is released. */
  readonly stored?: SavedIssue;
  /** The stored issue that a new approval or resumption was allowed to rely on. */
  readonly judged?: JudgedSource;
  /** The audited conflict that ends the command before its transaction. */
  readonly blocked?: typeof sourceConflict;
};

/** The transaction alone answers the command. */
const nothingPrepared: Prepared = {};

/**
 * Ask the issue host on behalf of one command. A refused access is audited and gives `false`. The
 * projection tells whether the request is about a reference or about a stored issue.
 */
function askIssueHost<A>(
  access: SessionAccess,
  input: Command,
  request: Effect.Effect<A, IssueRefusal>,
  project: IssueProjection,
) {
  /** Record the refusal like any other denied command. */
  function onDenied() {
    return refuse(access, input, "forbidden");
  }

  return request.pipe(Effect.mapError(project), Effect.catchTag("Denied", onDenied));
}

/** Verify that the caller may still read the issue of an accepted command. */
const confirmSource = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  source: SavedIssue,
) {
  const issues = yield* openIssues(access.session);

  const confirmation = issues.confirm(source).pipe(Effect.as(true));

  const confirmed = yield* askIssueHost(access, input, confirmation, storedIssueFailure);
  if (!confirmed) {
    return false;
  }

  // Waiting for the issue host may have outlasted the grant on the command.
  return access.canSubmit(input) || (yield* refuse(access, input, "forbidden"));
});

/** Capture the issue for a request key that nobody used yet. */
const prepareCapture = Effect.fn(function* (access: SessionAccess, input: IssueStart) {
  const issues = yield* openIssues(access.session);

  const capture = issues.capture(input.issue);

  const captured = yield* askIssueHost(access, input, capture, referenceFailure);

  return (
    captured && {
      captured,
      // The access can end during the transaction, so the receipt of a new start needs it too.
      stored: captured,
    }
  );
});

/** Keep the stored issue of an accepted command, so that a later edit cannot change the answer. */
const prepareRepeat = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  source: SavedIssue,
) {
  const confirmed = yield* confirmSource(access, input, source);

  return (
    confirmed && {
      stored: source,
    }
  );
});

/** Learn what became of an earlier command with this request key, or nothing for an unused key. */
const earlierOutcome = Effect.fn(function* (input: Command) {
  const prior = yield* priorCommand(input, commandDigest(input));

  return prior && replayOutcome(prior);
});

/** Capture the issue of a new start, or confirm the stored issue of a repeated one. */
const prepareStart = Effect.fn(function* (access: SessionAccess, input: IssueStart) {
  // Without the grant on the task, a caller could use the shared account to ask about any issue.
  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return false;
  }

  const outcome = yield* earlierOutcome(input);
  if (!outcome) {
    return yield* prepareCapture(access, input);
  }

  // The transaction answers a reused key and a revoked start without their issue.
  if (typeof outcome === "string") {
    return nothingPrepared;
  }

  const { source } = yield* loadRunSource(outcome.ticket);

  return yield* prepareRepeat(access, input, source);
});

/** Require the same plan and execution at or beyond the cursor on the original receipt. */
function identifies(run: Run, ticket: Ticket) {
  const { projectId, runId, executionId, digest, cursor } = run.ticket;

  return (
    projectId === ticket.projectId &&
    runId === ticket.runId &&
    executionId === ticket.executionId &&
    digest === ticket.digest &&
    cursor >= ticket.cursor
  );
}

/** Only stale or invalid versions indicate the absence of a trustworthy plan. */
function absentPlan(error: Blocked) {
  return unknownVersion(error.reason) ? Effect.succeed(undefined) : Effect.fail(error);
}

/** A stored receipt must still point to the run selected by its command. */
function receiptMismatch(run: Run, ticket?: Ticket) {
  return ticket !== undefined && !identifies(run, ticket);
}

/** Recheck launch policy against the approved snapshot, never a new profile selection. */
function lostProfile(access: SessionAccess, input: Command, run: Run) {
  return actionOf(input) === "start" && profileRevoked(access.session, run.definition.snapshot);
}

/** Refuse a start whose frozen profile has lost a permission. Other commands pass. */
const requireProfile = Effect.fn(function* (access: SessionAccess, input: Command, run: Run) {
  return !lostProfile(access, input, run) || (yield* refuse(access, input, "forbidden"));
});

/** Find the run of a command and what its approval allows, or refuse a run that does not fit. */
const examineRun = Effect.fn(function* (access: SessionAccess, input: Command, ticket?: Ticket) {
  const run = yield* loadGuided(input).pipe(Effect.catchTag("GuidedBlocked", absentPlan));
  if (!run) {
    return yield* refuse(access, input, "forbidden");
  }

  if (receiptMismatch(run, ticket)) {
    return yield* refuse(access, input, "mismatch");
  }

  const grant = yield* disclosure(run, actionOf(input), access.bindAuthority(input));

  return {
    run,
    ...grant,
  };
});

/** A run whose approval was looked up without a change and without an audit entry. */
type ExaminedRun = Exclude<
  Effect.Success<ReturnType<typeof examineRun>>,
  /** The refusal is already in the audit. */
  false
>;

/** Refuse a run that its approval or a grant of the caller does not allow to show. */
const requireVisible = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  { run, scope, event, reason }: ExaminedRun,
) {
  if (reason) {
    return yield* refuse(access, input, reason, scope);
  }

  // The host can withdraw either grant while resolving the approval.
  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return false;
  }

  const permitted = yield* requireProfile(access, input, run);
  if (!permitted) {
    return false;
  }

  return {
    scope,
    event,
    run,
  };
});

/** Prove the caller can see the original operation before exposing either replay or conflict. */
const visibleRun = Effect.fn(function* (access: SessionAccess, input: Command, ticket?: Ticket) {
  const examined = yield* examineRun(access, input, ticket);

  return examined && (yield* requireVisible(access, input, examined));
});

/** A journal-only receipt cannot supply a plan for a disclosure check. */
function lacksPlan(prior: Previous) {
  return prior.source === "journal" && !prior.guided;
}

/** Both grants matter even if a changed payload targets a different task. */
const authorizeBoth = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  original: Command,
  purpose: Purpose,
) {
  const allowed = yield* authorize(access, submitted);
  if (!allowed) {
    return false;
  }

  const recorded = yield* authorize(access, original, purpose);
  if (!recorded) {
    return false;
  }

  // Waiting for the host's answer on the original may have outlasted the submitted grant.
  return access.canSubmit(submitted) || (yield* refuse(access, submitted, "forbidden"));
});

/** Recheck the recorded command and its run before revealing an earlier receipt or conflict. */
const replayScope = Effect.fn(function* (access: SessionAccess, input: Command, prior: Previous) {
  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return undefined;
  }

  const ticket = prior.source === "client" ? prior.ticket : undefined;

  return yield* visibleRun(access, input, ticket);
});

/** Check the grants for a saved decision. Record refusals only, leaving the allowed entry to the caller. */
const recordedGrant = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  input: Command,
  prior: Previous,
) {
  const visible = yield* replayScope(access, input, prior);
  if (!visible) {
    return false;
  }

  const outcome = replayOutcome(prior);
  if (outcome === "revoked") {
    return yield* refuse(access, input, "revoked");
  }

  if (outcome === "conflict") {
    // The submitted task's grant may have expired while checking the original one.
    const stillAllowed = yield* authorize(access, submitted);
    if (!stillAllowed) {
      return false;
    }
  }

  return {
    ...visible,
    disclosure: outcome === "conflict" ? "conflict" : "replay",
  } as const;
});

/** Disclose a saved decision only under the current grant for the original command. */
const authorizeRecordedCommand = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  input: Command,
  prior: Previous,
) {
  const grant = yield* recordedGrant(access, submitted, input, prior);
  if (!grant) {
    return false;
  }

  const { scope, run, disclosure } = grant;

  yield* auditCommandGrant(input, actionOf(input), scope, run.start.operationId, disclosure);

  return true;
});

/** Check both command identities under the request lock without applying the command again. */
const canReplay = Effect.fn(function* (access: SessionAccess, submitted: Command, prior: Previous) {
  const decoded = yield* decodeCommand(prior.command).pipe(Effect.option);
  if (decoded._tag === "None") {
    return yield* refuse(access, submitted, "invalid");
  }

  const input = decoded.value;

  if (lacksPlan(prior)) {
    return yield* authorizeBoth(access, submitted, input, "journalConflict");
  }

  return yield* authorizeRecordedCommand(access, submitted, input, prior);
});

/** A refused identity means a lost grant. An unreachable host remains a separate failure. */
function refusedAuthority(error: Blocked) {
  return error.reason === "Denied" ? Effect.succeed(undefined) : Effect.fail(error);
}

/** Ask the host alone, because a ledger query may have waited past its previous answer. */
const lateDenial = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  { scope, event }: Approval,
) {
  const authority = access.bindAuthority(input);

  const facts = yield* authority(scope, event).pipe(
    Effect.catchTag("GuidedBlocked", refusedAuthority),
  );
  if (!facts) {
    return "forbidden";
  }

  return yield* currentDenial(
    {
      scope,
      event,
    },
    facts,
  );
});

/** Recheck a plan that may have changed hands since the command's audit was written. */
const planRelease = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  grant:
    /** The approval just verified against the ledger. */
    | Approval
    /** The ledger check has already recorded a refusal. */
    | false,
) {
  if (!grant) {
    return false;
  }

  const reason = yield* lateDenial(access, input, grant);

  return reason === undefined || (yield* refuse(access, input, reason, grant.scope));
});

/** Without a stored command only a conflict about the submitted target remains. */
const unrecordedRelease = Effect.fn(function* (access: SessionAccess, input: Command) {
  if (!("action" in input)) {
    return yield* authorize(access, input);
  }

  const visible = yield* visibleRun(access, input);

  return yield* planRelease(access, input, visible);
});

/** Repeat the disclosure checks for the command stored under this key. */
const recordedRelease = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  prior: Previous,
) {
  const input = yield* decodeCommand(prior.command);

  if (lacksPlan(prior)) {
    return yield* authorizeBoth(access, submitted, input, "preflight");
  }

  const grant = yield* recordedGrant(access, submitted, input, prior);
  if (!grant) {
    return false;
  }

  const released = yield* planRelease(access, input, grant);
  if (!released) {
    return false;
  }

  // The ledger queries above ran after the first task grants. Only the host is asked from here on.
  const allowed = yield* authorizeBoth(access, submitted, input, "preflight");
  if (!allowed) {
    return false;
  }

  // Those answers may have outlasted the launch profile, which is read without waiting.
  return yield* requireProfile(access, input, grant.run);
});

/**
 * Decide the release after the audit, commit and cleanup, any of which can outlive a grant.
 * Run outside a transaction so that a commit cannot wait after the host's last answer.
 */
const mayRelease = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  outcome: Settled,
) {
  // Such a conflict stores nothing, so another command may have taken this key since.
  const prior = leavesKeyUnused(outcome)
    ? undefined
    : yield* priorCommand(submitted, commandDigest(submitted));

  if (!prior) {
    return yield* unrecordedRelease(access, submitted);
  }

  return yield* recordedRelease(access, submitted, prior);
});

/** A versioned decision or control for an existing plan. */
type PlanAction =
  /** An approval or rejection for the current gate. */
  | typeof Decision.Type
  /** A pause, resume or cancellation of the current attempt. */
  | typeof Control.Type;

/** Apply one versioned decision or control and audit it using this command's own key. */
const recordAction = Effect.fn(function* (host: GuidedHost, input: PlanAction) {
  const { projectId, runId, executionId, digest, expectedVersion: cursor, action } = input;

  const ticket = {
    projectId,
    runId,
    executionId,
    digest,
    cursor,
  };

  const run = yield* actGuided(host, ticket, action);

  // The approval ledger uses the launch key. Record this command before its receipt commits.
  const scope = yield* scopeFor(run);

  yield* auditCommandGrant(input, action, scope, run.start.operationId);

  return run;
});

/** The caller lost access after the action was audited but before it committed. */
class RevokedAction extends Data.TaggedError("RevokedAction")<{
  /** Cause to record once the rollback has removed the allowed entry. */
  readonly reason: string;
  /** Plan that the refused action addressed. */
  readonly scope: Approval["scope"];
}> {}

/** Check the last grant before commit, when the transition can still be undone. */
const confirmAction = Effect.fn(function* (access: SessionAccess, input: PlanAction, run: Run) {
  const { reason, ...approval } = yield* disclosure(run, input.action, access.bindAuthority(input));

  // The ledger queries ran after the first authority lookup, so ask the host once more.
  const lost = reason ?? (yield* lateDenial(access, input, approval));
  if (lost !== undefined) {
    return yield* new RevokedAction({
      reason: lost,
      scope: approval.scope,
    });
  }
});

/** Single out a refusal, whose audit must survive. Any other failure leaves nothing to keep. */
function isRefusal(error: unknown): error is Blocked {
  return error instanceof Blocked && error.reason === "Denied";
}

/**
 * The stored record is not the one that the preparation judged. Until the lock a grant can return,
 * the start of the run can commit, or its record can change or vanish. The digest tells, because
 * another record can carry the same version. A run without an issue has nothing on both sides.
 */
const lacksJudgement = Effect.fn(function* (input: PlanAction, judged?: JudgedSource) {
  if (!reliesOnIssue(input)) {
    return false;
  }

  const stored = yield* findRunSource(input);

  return stored?.digest !== judged?.digest;
});

/** Fail a step on an issue that nobody judged, so that the rollback removes the step. */
const requireJudgement = Effect.fn(function* (input: PlanAction, judged?: JudgedSource) {
  const unjudged = yield* lacksJudgement(input, judged);
  if (unjudged) {
    return yield* Effect.fail(unavailable);
  }
});

/** Undo an action whose grant ended during its audit, then record the refusal outside the savepoint. */
const applyAction = Effect.fn(function* (
  access: SessionAccess,
  input: PlanAction,
  { judged }: Prepared,
) {
  const sql = yield* SqlClient.SqlClient;

  const host = access.bindHost(input);

  /** Check the issue and then the grant, once the action and its audit are written. */
  const confirm = Effect.fn(function* (result: Run | Blocked) {
    // A refusal relies on no issue and has no grant to lose.
    if (result instanceof Blocked) {
      return;
    }

    yield* requireJudgement(input, judged);

    yield* confirmAction(access, input, result);
  });

  /** Report the late loss like any other denial that is already in the audit. */
  const reject = Effect.fn(function* ({ reason, scope }: RevokedAction) {
    yield* refuse(access, input, reason, scope);

    return yield* new RecordedDenial();
  });

  // Keep a refusal as data. Failing here would roll back the audit it has written.
  const attempt = recordAction(host, input).pipe(
    Effect.catchIf(isRefusal, Effect.succeed),
    Effect.tap(confirm),
  );

  const result = yield* sql.withTransaction(attempt).pipe(Effect.catchTag("RevokedAction", reject));

  return result instanceof Blocked ? yield* result : result;
});

/** Both public and internal key collisions require a fresh grant before disclosure. */
function startConflict(error: Effect.Error<ReturnType<typeof startGuided>>) {
  if (error._tag === "GuidedBlocked") {
    return unknownVersion(error.reason);
  }

  return (
    error._tag === "VersionConflict" ||
    error._tag === "ExecutionConflict" ||
    error._tag === "RequestConflict"
  );
}

/** A lock wait can outlive the grant preceding the savepoint. */
const recheckConflict = Effect.fn(function* (host: GuidedHost, launch: typeof LaunchInput.Type) {
  const allowed = yield* checkStartAccess(launch.command, host.authorize, "preflight");
  if (!allowed) {
    return yield* new RecordedDenial();
  }
});

/** Propagate the original launch result unless a newer denial now protects the conflict. */
const launchRun = Effect.fn(function* (host: GuidedHost, launch: typeof LaunchInput.Type) {
  const result = yield* Effect.result(startGuided(host, launch));
  if (result._tag === "Success") {
    return result.success;
  }

  if (startConflict(result.failure)) {
    yield* recheckConflict(host, launch);
  }

  return yield* Effect.fail(result.failure);
});

/** A start that names an issue must not create a run without it. */
function lacksCapture(input: Command, captured?: SavedIssue) {
  return namesIssue(input) && captured === undefined;
}

/** Store the issue beside the run that it started, within the transaction that creates the run. */
function storeCapture(input: typeof Start.Type, profile: string, source: SavedIssue) {
  const { projectId, runId, executionId, actorId, requestId } = input;

  return recordRunSource({
    projectId,
    runId,
    executionId,
    actorId,
    requestId,
    profile,
    source,
  });
}

/** The part of a launch that holds its frozen inputs. */
type FrozenInputs = Pick<
  typeof LaunchInput.Type,
  /** A start without inputs has no such field. */
  "inputs"
>;

/** Hide the problem of a stored file, so that it looks like an absent one. */
function hideProblem() {
  return missing;
}

/** Describe stored bytes by what they are, because a reference claims no type. */
function inspectStored(bytes: Uint8Array): Effect.Effect<InputFacts, typeof missing> {
  const type = detectInputType(bytes);
  if (!type) {
    return Effect.fail(missing);
  }

  return Effect.fromResult(inspectInput(bytes, type)).pipe(Effect.mapError(hideProblem));
}

/** Read one input with the access of the actor who starts the run, then describe it. */
const freezeInput = Effect.fn(function* (
  { actorId, projectId }: typeof Start.Type,
  reference: string,
) {
  const { ownerId, digest, required } = parseReference(reference);

  const reader = {
    actorId,
    projectId,
  };

  const artifact = {
    ownerId,
    digest,
  };

  const bytes = yield* readArtifact(reader, artifact).pipe(Effect.mapError(readFailure));

  const facts = yield* inspectStored(bytes);

  return {
    ...artifact,
    required,
    ...facts,
  };
});

/** The inputs of a start are too large together. This failure undoes its transaction. */
class OversizedInputs extends Data.TaggedError("OversizedInputs") {}

/** Explain why the inputs of a start cannot be frozen. */
type FreezeFailure =
  /** One input is absent, hidden or unusable, or its storage does not answer. */
  | Failure
  /** Each input is usable, but one manifest cannot hold all of them. */
  | OversizedInputs;

/** Put the complete manifest into its field, or refuse a list that is too large together. */
function buildManifest(
  inputs: NonNullable<FrozenInputs["inputs"]>,
): Effect.Effect<FrozenInputs, OversizedInputs> {
  if (!fitsTotalSize(inputs)) {
    return Effect.fail(new OversizedInputs());
  }

  return Effect.succeed({
    inputs,
  });
}

/** Freeze the inputs of a start in their order. One unavailable input refuses the whole start. */
function freezeInputs(
  input: typeof Start.Type,
): Effect.Effect<FrozenInputs, FreezeFailure, SqlClient.SqlClient> {
  if (!input.inputs) {
    return Effect.succeed({});
  }

  /** Read one reference on behalf of this start. */
  function freeze(reference: string) {
    return freezeInput(input, reference);
  }

  // One at a time, so that only one file is in memory.
  return Effect.forEach(input.inputs, freeze).pipe(Effect.flatMap(buildManifest));
}

/** Recheck access after preparation, before exposing a settings error or entering the savepoint. */
const execute = Effect.fn(function* (access: SessionAccess, input: Command, prepared: Prepared) {
  if ("action" in input) {
    return yield* applyAction(access, input, prepared);
  }

  const { captured } = prepared;

  const command = journalCommand(input);

  const selection = Struct.pick(input, ["projectId", "taskId", "profile"]);

  const resolved = yield* Effect.result(settings(access.session, selection));

  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return yield* new RecordedDenial();
  }

  const launch = yield* Effect.fromResult(resolved);

  if (lacksCapture(input, captured)) {
    return yield* Effect.fail(unavailable);
  }

  // The launch asks for the grant again, because reading the files takes time.
  const frozen = yield* freezeInputs(input);

  const host = access.bindHost(input, launch.snapshot);

  const run = yield* launchRun(host, {
    command,
    ...launch,
    ...frozen,
  });

  if (captured) {
    yield* storeCapture(input, launch.snapshot.name, captured);
  }

  return run;
});

const versionConflict = {
  conflict: "version",
} as const;

/** A conflict about an existing plan requires a grant for the original operation. */
const auditConflict = Effect.fn(function* (
  access: SessionAccess,
  input: PlanAction,
  cause:
    /** The plan advanced past the submitted version. */
    | "conflict"
    /**
     * The issue changed, its brief has an open item, or the approval names another record than the
     * stored one or a record for a run without an issue.
     */
    | "source",
) {
  const visible = yield* visibleRun(access, input);
  if (!visible) {
    return false;
  }

  const { scope, run } = visible;

  yield* auditCommandGrant(input, input.action, scope, run.start.operationId, cause);

  return true;
});

/** Report a stale version only to a caller who may see the plan. */
const discloseConflict = Effect.fn(function* (access: SessionAccess, input: Command) {
  // A start was already audited before the journal savepoint.
  if (!("action" in input)) {
    return versionConflict;
  }

  const audited = yield* auditConflict(access, input, "conflict");

  return audited ? versionConflict : undefined;
});

/** A revoked approval reserves its key without returning a successful receipt. */
function deniedReceipt(ticket: Ticket) {
  return {
    ticket,
    denied: true,
    accepted: null,
  };
}

/** Keep transient refusals retryable and store a revocation only when the ledger has a ticket. */
const declined = Effect.fn(function* (access: SessionAccess, input: Command, error: Blocked) {
  if (unknownVersion(error.reason)) {
    return yield* discloseConflict(access, input);
  }

  if (error.reason !== "Denied") {
    return yield* error;
  }

  if (!(error instanceof RecordedDenial)) {
    yield* refuse(access, input, "forbidden");

    return undefined;
  }

  if (!error.ticket) {
    return undefined;
  }

  // The approval audit uses the start key. Bind a later revocation to its own command too.
  if ("action" in input) {
    yield* refuse(access, input, "revoked");
  }

  return deniedReceipt(error.ticket);
});

/** Name a judged record by its version and by the digest of its bytes. */
function contentOf({ source, digest }: JudgedSource): AcceptedContent {
  return {
    contentVersion: source.contentVersion,
    sourceDigest: digest,
  };
}

/** Name the record that an approval accepts. Every other command accepts none. */
function acceptedContent(input: Command, { judged }: Prepared) {
  if (actionOf(input) !== "approve") {
    return null;
  }

  // A run without an issue has nothing to judge.
  return judged ? contentOf(judged) : null;
}

/** Project only the cursor needed by a successful receipt, beside the record that it accepts. */
function acceptedReceipt(run: Run, accepted: AcceptedContent | null) {
  return {
    ticket: run.ticket,
    denied: false,
    accepted,
  };
}

/** Preserve a version collision as data so the outer authorization audit can commit. */
function staleVersion() {
  return Effect.succeed(versionConflict);
}

/** Keep payload reuse distinct from a stale run version. */
function reusedKey() {
  return Effect.succeed({
    conflict: "request",
  } as const);
}

/** Convert expected failures after the transition has rolled back to its savepoint. */
function transition(access: SessionAccess, input: Command, prepared: Prepared) {
  /** Check the original caller again before disclosing the failed transition. */
  function onBlocked(error: Blocked) {
    return declined(access, input, error);
  }

  /** Bind the receipt of an approval to the content that was judged for it. */
  function onAccepted(run: Run) {
    return acceptedReceipt(run, acceptedContent(input, prepared));
  }

  return execute(access, input, prepared).pipe(
    Effect.map(onAccepted),
    Effect.catchTag(["VersionConflict", "ExecutionConflict"], staleVersion),
    Effect.catchTag("RequestConflict", reusedKey),
    Effect.catchTag("GuidedBlocked", onBlocked),
  );
}

/** Bind the submitted command to the callbacks invoked under the journal lock. */
function submitCommand(access: SessionAccess, input: Command, prepared: Prepared) {
  /** Reauthorize the stored payload even when this submission differs from it. */
  function replay(prior: Previous) {
    return canReplay(access, input, prior);
  }

  return submitOnce(input, commandDigest(input), {
    authorize: authorize(access, input),
    replay,
    execute: transition(access, input, prepared),
  });
}

/** A command that lets the work on a captured issue begin or go on. */
type IssueAction = PlanAction & {
  /** The steps that are judged by the issue. Every other action can always stop a run. */
  readonly action:
    /** Accept the plan and the captured issue behind it. */
    | "approve"
    /** Continue a paused run. */
    | "resume";
};

/** Rejecting, pausing and cancelling never wait for the host of an issue. */
function reliesOnIssue(input: Command): input is IssueAction {
  return "action" in input && (input.action === "approve" || input.action === "resume");
}

/** Describe an issue whose access was granted by what the host and the review say now. */
function comparedStanding(
  current: boolean,
  { conflicts, questions, unreviewedComments }: IssueBrief,
): IssueStanding {
  return {
    access: "granted",
    content: current ? "current" : "changed",
    open: {
      conflicts: conflicts.length,
      questions: questions.length,
      unreviewedComments,
    },
  };
}

/** Compare the captured content with its host, then count the open items of its brief. */
const compareSource = Effect.fn(function* (issues: IssueSource, source: SavedIssue) {
  const check = yield* Effect.result(issues.recheck(source));
  if (check._tag === "Failure") {
    return refusedStanding(check.failure);
  }

  const brief = yield* Effect.fromResult(issues.brief(source)).pipe(
    Effect.mapError(serviceFailure),
  );

  return comparedStanding(check.success.current, brief);
});

/** Only an approval accepts the content. A resumed run was approved with the captured one. */
function inspectSource(
  { action }: IssueAction,
  issues: IssueSource,
  source: SavedIssue,
): Effect.Effect<IssueStanding, typeof unavailable> {
  return action === "approve" ? compareSource(issues, source) : confirmStanding(issues, source);
}

/** Answer with the `source` conflict. Only a caller who may see the run learns of it. */
const blockBySource = Effect.fn(function* (access: SessionAccess, input: IssueAction) {
  const audited = yield* auditConflict(access, input, "source");

  return (
    audited && {
      blocked: sourceConflict,
    }
  );
});

/** Turn the decision about the issue into a preparation. Only `allow` reaches the transaction. */
const applyVerdict = Effect.fn(function* (
  access: SessionAccess,
  input: IssueAction,
  judged: JudgedSource,
  verdict: IssueVerdict,
) {
  switch (verdict) {
    case "allow":
      return {
        judged,
      };
    case "denied":
      return yield* refuse(access, input, "forbidden");
    case "unavailable":
      return yield* Effect.fail(unavailable);
    case "changed":
    case "unclear":
      return yield* blockBySource(access, input);
  }
});

/** Read the digest of the record that an approval names. A resumption has no such field. */
function namedDigest(input: IssueAction) {
  return "sourceDigest" in input ? input.sourceDigest : undefined;
}

/** The approver read another record than the stored one. Without a digest nobody can tell. */
function namesOtherRecord(input: IssueAction, { digest }: JudgedSource) {
  const named = namedDigest(input);

  return named !== undefined && named !== digest;
}

/** Judge a new approval or resumption by the stored issue of its run. */
const judgeAction = Effect.fn(function* (
  access: SessionAccess,
  input: IssueAction,
  stored: JudgedSource,
) {
  // A mismatch is already certain, so a silent or refusing host must not turn it into 503 or 403.
  // `requireJudgement` compares the stored record again under the lock.
  if (namesOtherRecord(input, stored)) {
    return yield* blockBySource(access, input);
  }

  const issues = yield* openIssues(access.session);

  const standing = yield* inspectSource(input, issues, stored.source);

  return yield* applyVerdict(access, input, stored, judgeIssueStep(input.action, standing));
});

/** The start of the run named no issue. A damaged or a removed record still belongs to one. */
function startedWithoutIssue(stored: Result.Result<unknown, ReadError>) {
  return stored._tag === "Failure" && stored.failure.reason === "Absent";
}

/** The approval behind a paused run no longer allows to resume it. */
function losesApproval({ action }: IssueAction, { reason }: ExaminedRun) {
  return action === "resume" && reason !== undefined;
}

/**
 * Check the issue of a run before a decision relies on it. A run without one asks nobody, but a new
 * approval that names a record for it gets the conflict `source`. A repeat of an accepted approval
 * that named a record fails as unavailable if the record and the start are both lost.
 */
const prepareAction = Effect.fn(function* (access: SessionAccess, input: IssueAction) {
  const stored = yield* Effect.result(loadRunSource(input));

  const withoutIssue = startedWithoutIssue(stored);

  const reliesOnNothing = withoutIssue && namedDigest(input) === undefined;
  if (reliesOnNothing) {
    return nothingPrepared;
  }

  const outcome = yield* earlierOutcome(input);

  // The transaction answers a reused key and a revoked approval without their issue.
  if (typeof outcome === "string") {
    return nothingPrepared;
  }

  const examined = yield* examineRun(access, input, outcome?.ticket);
  if (!examined) {
    return false;
  }

  // Only the transaction can revoke the approval, so that a returning role does not revive it. If
  // the role is back by then, the step fails there, because nobody judged the issue.
  const isRevocation = !outcome && losesApproval(input, examined);
  if (isRevocation) {
    return nothingPrepared;
  }

  // Only a caller who may decide on the run learns anything about its issue.
  const visible = yield* requireVisible(access, input, examined);
  if (!visible) {
    return false;
  }

  // The new approval names a record, and this run never had one.
  const namesMissingRecord = withoutIssue && !outcome;
  if (namesMissingRecord) {
    return yield* blockBySource(access, input);
  }

  // The first approval had a record, so a repeat that finds none fails here as unavailable.
  const record = yield* Effect.fromResult(stored);

  return outcome
    ? yield* prepareRepeat(access, input, record.source)
    : yield* judgeAction(access, input, record);
});

/** A command that needs an answer about an issue before its transaction. */
type IssueCommand =
  /** The start captures the issue that it names. */
  | IssueStart
  /** The approval or resumption relies on the stored issue of its run. */
  | IssueAction;

/** Every other command reaches its transaction without a question about an issue. */
function dependsOnIssue(input: Command): input is IssueCommand {
  return namesIssue(input) || reliesOnIssue(input);
}

/**
 * Ask about the issue of a command before its transaction, because a host can answer slowly.
 * The transaction checks every grant again under its lock. Only a refused access and a conflict
 * about the issue end the command here, and neither stores it.
 */
const prepare = Effect.fn(function* (access: SessionAccess, input: Command) {
  if (!dependsOnIssue(input)) {
    return nothingPrepared;
  }

  // Stop here, because a grant that returns later would reach the transaction without a judgement.
  if (!access.canSubmit(input)) {
    return yield* refuse(access, input, "forbidden");
  }

  return namesIssue(input)
    ? yield* prepareStart(access, input)
    : yield* prepareAction(access, input);
});

/** The inputs of a start exceed the limit of one manifest together. */
const inputsConflict = {
  conflict: "inputs",
} as const;

/** Report the oversized list as data once the rollback has removed every trace of the start. */
function oversizedInputs() {
  return Effect.succeed(inputsConflict);
}

/** Commit one prepared command. Its release still asks for the grant before a conflict is shown. */
function commitCommand(access: SessionAccess, input: Command, prepared: Prepared) {
  return submitCommand(access, input, prepared).pipe(
    Effect.catchTag("OversizedInputs", oversizedInputs),
  );
}

/**
 * Prepare and commit one command. Of two equal starts that race, the later one receives the stored
 * receipt. Its own capture is not saved and only serves the check before the release.
 */
const settle = Effect.fn(function* (access: SessionAccess, input: Command) {
  const prepared: Prepared | false = yield* prepare(access, input);
  if (!prepared) {
    return undefined;
  }

  const { stored, blocked } = prepared;

  const outcome: Settled | undefined = blocked ?? (yield* commitCommand(access, input, prepared));

  return (
    outcome && {
      outcome,
      stored,
    }
  );
});

/** A settled command with the issue that its release has to confirm. */
type SettledCommand = NonNullable<Effect.Success<ReturnType<typeof settle>>>;

/** Find the issue behind a receipt. A conflict shows nothing of an issue, so it asks no host. */
function receiptIssue({ outcome, stored }: SettledCommand) {
  return "conflict" in outcome ? undefined : stored;
}

/** Release the receipt of a start or a repeated command only while its issue may be read. */
const mayDisclose = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  settled: SettledCommand,
) {
  const issue = receiptIssue(settled);

  // The access may have ended while the transaction or the cleanup was waiting.
  const confirmed = issue === undefined || (yield* confirmSource(access, input, issue));
  if (!confirmed) {
    return false;
  }

  // Waiting for the issue host may have outlasted every other grant, so they are asked last.
  return yield* mayRelease(access, input, settled.outcome);
});

/** Only cancellation receipts require reconciliation with the external runtime. */
function cancelsExecution(input: Command) {
  return "action" in input && input.action === "cancel";
}

/** Settled command, holding either a ticket or the category of its conflict. */
type Settled =
  /** The transaction answered with a ticket or a conflict, or oversized inputs undid it. */
  | NonNullable<Effect.Success<ReturnType<typeof commitCommand>>>
  /** The issue of the run ended the command before its transaction. */
  | typeof sourceConflict;

/** Every conflict except a reused key stores nothing: the version, the issue and the inputs. */
function leavesKeyUnused(outcome: Settled) {
  return "conflict" in outcome && outcome.conflict !== "request";
}

/** A conflict carries no ticket, so nothing was cancelled even if the command asked for it. */
function isCommittedCancellation(
  input: Command,
  outcome: Settled,
): outcome is Exclude<
  Settled,
  {
    /** Select the refused outcomes. */
    conflict: unknown;
  }
> {
  return !("conflict" in outcome) && cancelsExecution(input);
}

/** Expected failure of a cleanup that starts after its cancellation has committed. */
type CleanupError = Effect.Error<ReturnType<typeof reconcileCancellation>>;

/** Name an expected failure without its details. */
function failureCategory(error: CleanupError) {
  return error instanceof Blocked ? error.reason : error._tag;
}

/** Tell a request that was stopped from a cleanup that broke. */
function unexpectedCategory(cause: Cause.Cause<CleanupError>) {
  return Cause.hasInterruptsOnly(cause) ? "Interrupted" : "Defect";
}

/** Reduce any ending to a fixed category, because its details may quote private state. */
function cleanupCategory(cause: Cause.Cause<CleanupError>) {
  const error = Cause.findErrorOption(cause);

  return Option.isSome(error) ? failureCategory(error.value) : unexpectedCategory(cause);
}

/** Leave the operator a record, because the caller may be refused without learning the cause. */
function reportHeldLease({ executionId }: Command, cause: Cause.Cause<CleanupError>) {
  return Effect.logError("Cancellation committed, but its external lease may still be held").pipe(
    Effect.annotateLogs({
      executionId,
      failure: cleanupCategory(cause),
    }),
  );
}

/** Release the external lease of a committed cancellation. Other outcomes leave the runtime alone. */
const retireCancelled = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  outcome: Settled,
) {
  if (!isCommittedCancellation(input, outcome)) {
    return;
  }

  /** Name the cancelled execution, which the failure itself may omit. */
  function report(cause: Cause.Cause<CleanupError>) {
    return reportHeldLease(input, cause);
  }

  // An interrupted request or a throwing policy holds the lease too, so expected errors are not enough.
  yield* reconcileCancellation(access.session.guided, outcome).pipe(Effect.onError(report));
});

/** Expose only the category of an authorized collision. */
function conflictFailure(
  reason:
    /** The request key already belongs to a different command. */
    | "request"
    /** The execution has advanced since the submitted version. */
    | "version"
    /** The issue of the run, or the record that the approval names, does not allow the approval. */
    | "source"
    /** The listed inputs are too large together. */
    | "inputs",
) {
  return {
    _tag: "Conflict",
    reason,
  } as const;
}

/** Reveal an unknown profile only under a grant that outlived the rollback. */
const discloseMissing = Effect.fn(function* (access: SessionAccess, input: Command) {
  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return undefined;
  }

  return yield* Effect.fail(missing);
});

/** Commit one authenticated request or return its original receipt under a fresh grant. */
const submit = Effect.fn(function* (access: SessionAccess, input: Command) {
  /** Hold the lookup failure until the caller's access is confirmed. */
  function onMissing() {
    return discloseMissing(access, input);
  }

  // Reject a forged key before it can even contend for another principal's lock.
  if (!sameCaller(access.session, input)) {
    yield* refuse(access, input, "identity").pipe(Effect.mapError(commandFailure));

    return yield* Effect.fail(denied);
  }

  const settled = yield* settle(access, input).pipe(
    Effect.catchTag("Missing", onMissing),
    Effect.mapError(commandFailure),
  );
  if (!settled) {
    return yield* Effect.fail(denied);
  }

  const { outcome } = settled;

  // Wait for commit so a rollback cannot trigger cleanup. A replay repairs interrupted cleanup.
  const cleanup = yield* Effect.result(retireCancelled(access, input, outcome));

  // Decide before reporting anything, including a cleanup that failed because access ended.
  const released = yield* mayDisclose(access, input, settled).pipe(Effect.mapError(commandFailure));
  if (!released) {
    return yield* Effect.fail(denied);
  }

  if ("conflict" in outcome) {
    return yield* Effect.fail(conflictFailure(outcome.conflict));
  }

  yield* Effect.fromResult(cleanup).pipe(Effect.mapError(commandFailure));

  return {
    requestId: input.requestId,
    ticket: outcome,
  };
});

/** Use the same credential and journal for the subscription's initial view and every page. */
function progressOperations(sql: SqlClient.SqlClient, access: SessionAccess) {
  /** Bind the run without caching any permission check. */
  function progress(run: RunKey) {
    /** Check the supplied view at the point it would be disclosed. */
    function grant(view?: Snapshot) {
      return access.canFollow(run, view);
    }

    return progressSource(sql, access.session, run, grant);
  }

  /** Read the latest authorized position and executions together. */
  function current(run: RunKey) {
    return snapshot(progress(run));
  }

  /** Resume strictly after the last event accepted by the client. */
  function events(run: RunKey, lastEventId?: string) {
    return subscribe(progress(run), lastEventId);
  }

  return {
    snapshot: current,
    events,
  };
}

/** Bind all request handlers once per layer acquisition. */
function handlers(sql: SqlClient.SqlClient, session: ClientSession) {
  const access = createSessionAccess(session);

  const provide = Effect.provideService(SqlClient.SqlClient, sql);

  /** Use one receipt namespace for all three command routes. */
  function command(input: Command) {
    return provide(submit(access, input));
  }

  /** Present the phase at the committed ticket without exposing private state. */
  function readStatus(key: Key) {
    const load = loadExecution(session, key);

    const execution = read(
      access,
      {
        operation: "status",
        input: key,
      },
      load,
    );

    return provide(execution.pipe(Effect.map(status)));
  }

  /** Return approved settings, even if the current task selection has changed. */
  function readPlan(key: Key) {
    const load = loadPlan(session, key);

    const query: ExecutionQuery = {
      operation: "plan",
      input: key,
    };

    /** Hold the plan back until the audit is written and its issue may be shown or not. */
    function release(loaded: LoadedPlan) {
      return releasePlan(access, query, loaded);
    }

    return provide(read(access, query, load).pipe(Effect.flatMap(release)));
  }

  /** Expose only the public portion of the resolved settings. */
  function loadPreview(input: typeof Selection.Type) {
    return settings(session, input).pipe(Effect.map(preview));
  }

  /** Preview a trusted selection without starting a run. */
  function configuration(input: typeof Selection.Type) {
    const load = loadPreview(input);

    return provide(
      read(
        access,
        {
          operation: "configuration",
          input,
        },
        load,
      ),
    );
  }

  /** List the runs of an issue that the caller may read. */
  function issueRuns(input: typeof IssueSelection.Type) {
    const load = loadIssueRuns(access, input);

    const query: IssueRunsQuery = {
      operation: "issueRuns",
      input,
    };

    /** Hold the list back until the access to its repository is confirmed after the audit. */
    function release(list: RunList) {
      return releaseIssueRuns(access, query, list);
    }

    return provide(read(access, query, load).pipe(Effect.flatMap(release)));
  }

  /** Show the captured issue of an execution and whether its host still holds that content. */
  function runSource(key: Key) {
    const load = loadSource(access, key);

    const query: ExecutionQuery = {
      operation: "runSource",
      input: key,
    };

    /** Hold the source back until its access and its record are confirmed after the audit. */
    function release(loaded: LoadedSource) {
      return releaseSource(access, query, loaded);
    }

    return provide(read(access, query, load).pipe(Effect.flatMap(release)));
  }

  /** Remove a captured text for good. It is no read, so it has audit entries of its own. */
  function removeSource(input: typeof SourceRemoval.Type) {
    return provide(submitRemoval(access, input));
  }

  /** Check a workflow start at its host without starting it. */
  function ciPreview(input: typeof CiStart.Type) {
    const load = forExecution(access, input, previewWorkflow(session, input));

    return provide(
      read(
        access,
        {
          operation: "ciPreview",
          input,
        },
        load,
      ),
    );
  }

  /** Start a workflow once. It is no read, so it has audit entries of its own. */
  function ciStart(input: typeof CiStart.Type) {
    return provide(submitCiStart(access, input));
  }

  /** Read the CI operations of a run and the actions of one repository. */
  function ciState(input: typeof CiSelection.Type) {
    const load = forExecution(access, input, readWorkflows(session, input));

    return provide(
      read(
        access,
        {
          operation: "ciState",
          input,
        },
        load,
      ),
    );
  }

  /** Show what the triggers of the project did, without asking a host. */
  function triggerState(input: typeof TriggerSelection.Type) {
    const load = readTriggers(access);

    return provide(
      read(
        access,
        {
          operation: "triggerState",
          input,
        },
        load,
      ),
    );
  }

  /** Judge one object now. A start that follows is audited as a command of its own. */
  function triggerRefresh(input: typeof TriggerRefresh.Type) {
    const load = refreshObject(access, submit, input);

    return provide(
      read(
        access,
        {
          operation: "triggerRefresh",
          input,
        },
        load,
      ),
    );
  }

  /** List the native requests of an execution. A hidden execution looks like an unknown one. */
  function pending(key: Key) {
    const load = listPending(session, key);

    const query: Query = {
      operation: "pending",
      input: key,
    };

    return provide(read(access, query, load).pipe(Effect.mapError(hideDenial)));
  }

  /** Reply to one native request. It is no read, so it has audit entries of its own. */
  function answer(input: typeof Answer.Type) {
    return provide(submitAnswer(access, input));
  }

  /** Import one file for later starts. It is no read, so it has audit entries of its own. */
  function importInput(input: InputFile) {
    return provide(submitImport(access, input));
  }

  /** Map storage failures without disclosing artifact contents or ownership. */
  function loadArtifact(input: typeof Artifact.Type) {
    return readArtifact(session, input).pipe(Effect.mapError(readFailure));
  }

  /** Read by owner as well as digest and audit before releasing the bytes. */
  function artifact(input: typeof Artifact.Type) {
    const load = loadArtifact(input);

    return provide(
      read(
        access,
        {
          operation: "artifact",
          input,
        },
        load,
      ),
    );
  }

  return Operations.of({
    start: command,
    decide: command,
    ...progressOperations(sql, access),
    control: command,
    status: readStatus,
    plan: readPlan,
    configuration,
    issueRuns,
    runSource,
    removeSource,
    ciPreview,
    ciStart,
    ciState,
    triggerState,
    triggerRefresh,
    pending,
    answer,
    importInput,
    artifact,
  });
}

/** Keep host-only settings out of a configuration response. */
function preview({ snapshot }: typeof Settings.Type) {
  return publicSettings(snapshot);
}

/**
 * Empty the trigger inbox of a session in the scope of the caller, at the start and after each wake.
 * Every start passes the same checks as a command of a client.
 * @param session Authenticated session. One without triggers gets a worker that does nothing.
 * @returns The way to wake the worker, which never waits and never fails.
 */
export function serveTriggers(session: ClientSession): Effect.Effect<
  TriggerWorker,
  never,
  /** Supply the migrated journal. */
  | SqlClient.SqlClient
  /** Supply the lifetime of the worker. */
  | Scope.Scope
> {
  return serveInbox(createSessionAccess(session), submit);
}

/** Bind client operations to the migrated journal and the host's guided workflow. */
export function localOperations(session: ClientSession) {
  /** Acquire the journal only when the layer is built. */
  function* connect() {
    const sql = yield* SqlClient.SqlClient;

    return handlers(sql, session);
  }

  return Layer.effect(Operations, Effect.gen(connect));
}
