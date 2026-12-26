import { Effect, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import type {
  IssueRule,
  TriggerDecision,
  TriggerDeferred,
  TriggerIgnored,
  WorkflowFacts,
} from "../core/trigger.ts";
import { commitStep, type StoreStep } from "./host-receipts.ts";

/** Identify what one rule does with one object of a repository. */
export type ObjectKey = {
  /** Identify the project of the rule. */
  readonly projectId: string;

  /** Identify the rule within the project. */
  readonly ruleId: string;

  /** Name the installation by the address of its API. */
  readonly apiRoot: string;

  /** Supply the immutable ID of the repository within the installation. */
  readonly repositoryId: string;

  /** Name the object within the repository, such as `issue/7` or `change/7`. */
  readonly object: string;
};

/** Identify a repository across all hosts, since two hosts can assign the same ID. */
export type RepositoryKey = Pick<
  ObjectKey,
  /** The address of the API names the installation. */
  | "apiRoot"
  /** The immutable ID names the repository within the installation. */
  | "repositoryId"
>;

/** Identify one change across all hosts. */
export type ChangeKey = RepositoryKey & {
  /** Supply the number of the change within its target repository. */
  readonly number: number;
};

/** Identify the evidence that one rule saves for one run. */
export type EvidenceKey = ObjectKey & {
  /** Identify the linked run. */
  readonly runId: string;
};

/** Supply the fields of a start command. The store does not know their names. */
export type StartCommand = Readonly<Record<string, string>>;

/** Name how a claim ended. */
export type Settlement =
  /** The run of the claim exists. */
  | "started"
  /** The claim ended without a run, so another one may replace it. */
  | "cancelled";

/** Receive the one claimed start of an object. */
export type Claim = {
  /** Identify the actor who claimed the start. */
  readonly actorId: string;

  /** Receive the digest of the rule under which the start was claimed. */
  readonly ruleDigest: string;

  /** Receive the saved command. A repeated submission must send exactly this one. */
  readonly command: StartCommand;

  /** Receive where the claim stands. */
  readonly state:
    /** The start may have been submitted, and nothing has confirmed its run yet. */
    | "pending"
    /** The claim has ended. */
    | Settlement;

  /** Identify the run that the command starts. */
  readonly runId: string;

  /** Identify the execution that the command starts. */
  readonly executionId: string;

  /** Receive how often the command was given out, counted from 1. */
  readonly attempts: number;
};

/** Supply a start that an actor wants to claim. */
export type NewClaim = Pick<
  Claim,
  /** The claim belongs to this actor. */
  | "actorId"
  /** The claim is valid for this content of the rule only. */
  | "ruleDigest"
  /** The run shows later whether the start succeeded. */
  | "runId"
  /** The execution shows later whether the run is finished. */
  | "executionId"
  /** The command is saved before anybody submits it. */
  | "command"
> & {
  /** Supply the present limits of the rule. */
  readonly limits: IssueRule["limits"];
};

/** Receive the answer to a claim. */
export type StartAnswer =
  /** The object has a claim. */
  | {
      /** Say what the caller does with the claim. */
      readonly _tag:
        /** The caller submits the saved command. */
        | "claimed"
        /** The caller submits nothing. */
        | "existing";

      /** Receive the claim as it is stored now. */
      readonly claim: Claim;
    }
  /** The caller submits nothing, and nothing was written. */
  | {
      /** Name the limit that is reached. */
      readonly _tag:
        /** The rule has no free place for another start. */
        | "limit"
        /** The command was given out as often as the rule permits. */
        | "attempts";
    };

/** Supply the evidence of a refresh. */
type Evidence = Extract<
  TriggerDecision,
  {
    /** Only a refresh supplies evidence. */
    readonly _tag: "refresh";
  }
>["evidence"];

/** Supply what one read of the host found. */
export type EvidenceWrite = {
  /** Supply the number that `nextRead` gave before the host was read. */
  readonly sequence: number;

  /** Supply the digest of the evidence. Equal evidence must have an equal digest. */
  readonly digest: string;

  /** Supply the evidence itself. */
  readonly evidence: Evidence;
};

/** Say what a write of evidence changed. */
export type EvidenceAnswer =
  /** The row holds this evidence now. */
  | "recorded"
  /** The row held this evidence before, so only its read number and the time of the read moved. */
  | "same"
  /** The row comes from this read or a later one, so nothing changed. */
  | "late";

/** Receive the last evidence that one rule saved for a run. */
export type StoredEvidence = Omit<
  EvidenceKey,
  /** The reader named the project. */
  "projectId"
> & {
  /** Receive the head commit that the evidence belongs to. */
  readonly head: string;

  /** Receive the workflow runs at this head. */
  readonly runs: readonly WorkflowFacts[];

  /** Receive the time at which this evidence was first stored, in epoch milliseconds. */
  readonly observedAt: number;
};

/** Supply one decision for the log. It has no field for a text of the host. */
export type NewDecision = Omit<
  ObjectKey,
  /** The rule can be missing. */
  | "ruleId"
  /** The object can be missing. */
  | "object"
> & {
  /** Identify the rule that decided. */
  readonly ruleId:
    /** This rule decided. */
    | string
    /** No rule matched. */
    | null;

  /** Name the object that was judged. */
  readonly object:
    /** The decision is about this object. */
    | string
    /** The event names no object. */
    | null;

  /** Say what was done. */
  readonly outcome:
    /** The rule decided. */
    | TriggerDecision["_tag"]
    /** The object stays open for a later attempt. */
    | "defer";

  /** Say why nothing was done. */
  readonly reason:
    /** The object is settled without any effect. */
    | TriggerIgnored
    /** The object waits for a later attempt. */
    | TriggerDeferred
    /** The decision had an effect, so it needs no reason. */
    | null;

  /** Identify the run that was started or refreshed. */
  readonly runId:
    /** The decision concerns this run. */
    | string
    /** No run was started or refreshed. */
    | null;
};

/** Receive one recorded decision. */
export type StoredDecision = Omit<
  NewDecision,
  /** The reader named the project. */
  "projectId"
> & {
  /** Receive the time of the decision in epoch milliseconds. */
  readonly recordedAt: number;
};

/** Receive one execution of a run. */
export type RunExecution = {
  /** Identify the run. */
  readonly runId: string;

  /** Identify the execution within the run. */
  readonly executionId: string;
};

/** Receive the row of a claim before its command is validated. */
type ClaimRow = Omit<
  Claim,
  /** The column holds unchecked JSON. */
  "command"
> & {
  /** Receive the saved command before it is validated. */
  readonly command: unknown;
};

/** Receive the row of an evidence before its facts are validated. */
type EvidenceRow = Omit<
  StoredEvidence,
  /** The column holds unchecked JSON. */
  "runs"
> & {
  /** Receive the saved facts before they are validated. */
  readonly facts: unknown;
};

/** Count what a rule already uses of its limits. */
type Usage = {
  /** Supply the number of its starts within the window. */
  readonly starts: number;

  /** Supply the number of its starts that are not finished. */
  readonly active: number;
};

/** Hold everything that decides about a claim, as it was read under the lock of the rule. */
type Standing = {
  /** Supply the claim that the object already has. */
  readonly stored:
    /** Somebody claimed the start before. */
    | Claim
    /** Nobody has claimed the start yet. */
    | undefined;

  /** The run of the stored claim exists. */
  readonly isSubmitted: boolean;

  /** Supply what the rule uses of its limits. */
  readonly usage: Usage;
};

/** Name the result of judging a claim. */
type StartVerdict =
  /** The run of the stored claim exists, so the claim has started. */
  | "found"
  /** The same start was claimed before, and its command is given out again. */
  | "repeated"
  /** The object takes the new claim. */
  | "created"
  /** The stored claim stays, and nobody submits it here. */
  | "kept"
  /** The command was given out as often as the rule permits. */
  | "attempts"
  /** The rule has no free place for another start. */
  | "limit";

/** Describe one stored attempt of a workflow. */
const workflowRun = S.Struct({
  /** Supply the path of the workflow, or the source of the pipeline. */
  workflow: S.String,

  /** Supply the decimal ID of the run as text. */
  runId: S.String,

  /** Supply the commit that the run checks. */
  sha: S.String,

  /** Supply the number of the attempt. */
  attempt: S.Int,

  /** Supply how far the attempt is. */
  progress: S.Literals([
    /** The attempt waits for its start. */
    "queued",
    /** The attempt has started and has not ended. */
    "running",
    /** The attempt has ended. */
    "completed",
  ]),

  /** Supply how the attempt ended, or null while it has not. */
  conclusion: S.NullOr(S.String),
});

/** Describe the stored part of the evidence that has no column of its own. */
const evidenceFacts = S.Struct({
  /** Supply the state of the change. Only an open one is refreshed. */
  state: S.Literal("open"),

  /** Supply the workflow runs. */
  runs: S.Array(workflowRun),
});

/** Validate the facts of a row, and reject fields that they do not declare. */
const decodeFacts = S.decodeUnknownResult(evidenceFacts, {
  onExcessProperty: "error",
});

/** Validate a start command. Any value other than text is refused. */
const decodeCommand = S.decodeUnknownResult(S.Record(S.String, S.String));

/** Take a validated value. Another shape is a defect of the caller or of the row. */
function requireShape<A>(decoded: Result.Result<A, unknown>): Effect.Effect<A> {
  if (Result.isFailure(decoded)) {
    // The decoding error prints the rejected value, which can hold the content of a command.
    return Effect.die(Error("A trigger value has an unexpected shape."));
  }

  return Effect.succeed(decoded.success);
}

/** Take the row of a query that always has one. */
function requireRow<A>([row]: readonly A[]): Effect.Effect<A> {
  if (row === undefined) {
    return Effect.die(Error("The trigger store did not answer."));
  }

  return Effect.succeed(row);
}

/** Match the rows of one rule and object. */
function ofKey(
  sql: SqlClient.SqlClient,
  { projectId, ruleId, apiRoot, repositoryId, object }: ObjectKey,
) {
  return sql`project_id=${projectId} and rule_id=${ruleId} and api_root=${apiRoot}
    and repository_id=${repositoryId} and object=${object}`;
}

/** Serialize the writers of the claims of one rule until the end of the transaction. */
const lockRule = Effect.fn(function* ({ projectId, ruleId }: ObjectKey) {
  const sql = yield* SqlClient.SqlClient;

  const key = `trigger-start/${JSON.stringify([projectId, ruleId])}`;

  yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
});

/** Validate the command of one row. */
const claimFrom = Effect.fn(function* (row: ClaimRow) {
  const claim: Claim = {
    ...row,
    command: yield* requireShape(decodeCommand(row.command)),
  };

  return claim;
});

/** Find the claim of an object. */
const findClaim = Effect.fn(function* (key: ObjectKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<ClaimRow>`select actor_id as "actorId",rule_digest as "ruleDigest",
      command,state,run_id as "runId",execution_id as "executionId",attempts
    from tessera_trigger_claims where ${ofKey(sql, key)}`;

  return row === undefined ? undefined : yield* claimFrom(row);
});

/** Read a claim that this transaction found or wrote before. */
const requireClaim = Effect.fn(function* (key: ObjectKey) {
  const claim = yield* findClaim(key);

  if (claim === undefined) {
    return yield* Effect.die(Error("The claim does not exist."));
  }

  return claim;
});

/** Look for a run in the project of the claim. Another project can use the same run ID. */
const hasRun = Effect.fn(function* ({ projectId }: ObjectKey, runId: string) {
  const sql = yield* SqlClient.SqlClient;

  const runs = yield* sql`select 1 from tessera_runs
    where project_id=${projectId} and run_id=${runId}`;

  return runs.length !== 0;
});

/** Count what the rule uses of its limits, by the clock of the database. */
const readUsage = Effect.fn(function* ({ projectId, ruleId }: ObjectKey, windowSeconds: number) {
  const sql = yield* SqlClient.SqlClient;

  // A started claim without a stored execution keeps its place, because nothing shows its end.
  const rows = yield* sql<Usage>`select
      count(*) filter(where claim.state<>'cancelled' and claim.created_at>
        clock_timestamp()-make_interval(secs => ${windowSeconds}::float8))::int as starts,
      count(*) filter(where claim.state='pending' or (claim.state='started' and not exists(
        select 1 from tessera_executions execution
        where execution.project_id=claim.project_id and execution.run_id=claim.run_id
          and execution.execution_id=claim.execution_id
          and execution.status in ('succeeded','failed','cancelled'))))::int as active
    from tessera_trigger_claims claim
    where claim.project_id=${projectId} and claim.rule_id=${ruleId}`;

  return yield* requireRow(rows);
});

/** Read everything that decides about a claim. The caller holds the lock of the rule. */
const readStanding = Effect.fn(function* (key: ObjectKey, { limits }: NewClaim) {
  const stored = yield* findClaim(key);

  const standing: Standing = {
    stored,
    isSubmitted: stored !== undefined && (yield* hasRun(key, stored.runId)),
    usage: yield* readUsage(key, limits.windowSeconds),
  };

  return standing;
});

/** Detect a rule without a free place for another start. */
function isAtLimit({ starts, active }: Usage, limits: NewClaim["limits"]) {
  return starts >= limits.starts || active >= limits.active;
}

/** Detect the same start of the same actor under an unchanged rule. */
function isRepeat(stored: Claim, { actorId, ruleDigest }: NewClaim) {
  const isSameStart = stored.actorId === actorId && stored.ruleDigest === ruleDigest;

  return stored.state === "pending" && isSameStart;
}

/** Judge a claim. An existing run comes first, so that no object is ever started twice. */
function judgeStart({ stored, isSubmitted, usage }: Standing, claim: NewClaim): StartVerdict {
  if (isSubmitted) {
    return "found";
  }

  const isFree = stored === undefined || stored.state === "cancelled";

  if (isFree) {
    return isAtLimit(usage, claim.limits) ? "limit" : "created";
  }

  // A started claim also stays if its run is gone, because the object did have its start.
  if (!isRepeat(stored, claim)) {
    return "kept";
  }

  return stored.attempts < claim.limits.attempts ? "repeated" : "attempts";
}

/** End a claim. One that already ended this way keeps its time. */
const moveClaim = Effect.fn(function* (key: ObjectKey, state: Settlement) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_trigger_claims set state=${state},settled_at=clock_timestamp()
    where ${ofKey(sql, key)} and state<>${state}`;
});

/** Count one more submission of the saved command. */
const raiseAttempts = Effect.fn(function* (key: ObjectKey) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_trigger_claims set attempts=attempts+1 where ${ofKey(sql, key)}`;
});

/** Store a new claim. The judgement lets it replace a cancelled one only. */
const saveClaim = Effect.fn(function* (key: ObjectKey, claim: NewClaim) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, ruleId, apiRoot, repositoryId, object } = key;

  const { actorId, ruleDigest, runId, executionId } = claim;

  const command = yield* requireShape(decodeCommand(claim.command));

  // Every column of the cancelled claim is replaced, also the time from which the window counts.
  yield* sql`insert into tessera_trigger_claims(
      project_id,rule_id,api_root,repository_id,object,
      actor_id,rule_digest,command,state,run_id,execution_id,attempts)
    values(${projectId},${ruleId},${apiRoot},${repositoryId},${object},
      ${actorId},${ruleDigest},${JSON.stringify(command)}::jsonb,'pending',
      ${runId},${executionId},1)
    on conflict(project_id,rule_id,api_root,repository_id,object) do update
    set actor_id=excluded.actor_id,rule_digest=excluded.rule_digest,command=excluded.command,
      state=excluded.state,run_id=excluded.run_id,execution_id=excluded.execution_id,
      attempts=excluded.attempts,created_at=excluded.created_at,settled_at=excluded.settled_at`;
});

/** Write what a verdict leaves behind. A kept claim and a reached limit leave nothing. */
const recordStart = Effect.fn(function* (key: ObjectKey, claim: NewClaim, verdict: StartVerdict) {
  if (verdict === "found") {
    yield* moveClaim(key, "started");
  }

  if (verdict === "repeated") {
    yield* raiseAttempts(key);
  }

  if (verdict === "created") {
    yield* saveClaim(key, claim);
  }
});

/** Answer a claim with the row as it is after the verdict. */
const answerStart = Effect.fn(function* (key: ObjectKey, verdict: StartVerdict) {
  const isRefused = verdict === "limit" || verdict === "attempts";

  if (isRefused) {
    const refused: StartAnswer = {
      _tag: verdict,
    };

    return refused;
  }

  const mustSubmit = verdict === "created" || verdict === "repeated";

  const answer: StartAnswer = {
    _tag: mustSubmit ? "claimed" : "existing",
    claim: yield* requireClaim(key),
  };

  return answer;
});

/** Decide about one claim while no other claim of the rule can change what it depends on. */
const decideStart = Effect.fn(function* (key: ObjectKey, claim: NewClaim) {
  yield* lockRule(key);

  const standing = yield* readStanding(key, claim);

  const verdict = judgeStart(standing, claim);

  yield* recordStart(key, claim, verdict);

  return yield* answerStart(key, verdict);
});

/**
 * Claim the one start of an object before its command is submitted. The answer arrives only after
 * the commit. After a crash the same call gives the saved command again.
 * @param key Rule and object of the start.
 * @param claim Start of an authorized actor with the present limits of the rule. A command that is
 * no flat record of text is a defect.
 * @returns The claim, and whether the caller has to submit its command, or the reached limit.
 */
export function claimStart(key: ObjectKey, claim: NewClaim): StoreStep<StartAnswer> {
  return commitStep(decideStart(key, claim));
}

/** Say how a claim ends. A settled one keeps its state, whatever happened to its run since. */
function settlementOf({ state }: Claim, isSubmitted: boolean): Settlement {
  if (state !== "pending") {
    return state;
  }

  return isSubmitted ? "started" : "cancelled";
}

/** End the claim of an object while no other writer can change it. */
const endClaim = Effect.fn(function* (key: ObjectKey) {
  yield* lockRule(key);

  const stored = yield* findClaim(key);

  if (stored === undefined) {
    return null;
  }

  const settlement = settlementOf(stored, yield* hasRun(key, stored.runId));

  yield* moveClaim(key, settlement);

  return settlement;
});

/**
 * Settle the claim of an object by looking for its run. Call this only when nobody can still submit
 * the command, because a cancelled claim gives its place to another start.
 * @param key Rule and object of the start.
 * @returns The final state of the claim, or null if the object has no claim.
 */
export function settleClaim(key: ObjectKey): StoreStep<Settlement | null> {
  return commitStep(endClaim(key));
}

/** Take the next number of the sequence. */
const takeNumber = Effect.fn(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    /** Receive the number, which stays far below the largest safe integer. */
    readonly number: number;
  }>`select nextval('tessera_trigger_reads')::float8 as number`;

  const { number } = yield* requireRow(rows);

  return number;
});

/**
 * Take the number of a read directly before the host is asked. A read that started later has a
 * higher number, so a slow answer cannot replace a newer one.
 */
export function nextRead(): StoreStep<number> {
  return commitStep(takeNumber());
}

/** Keep the declared fields of a workflow run. The type also allows others with free text. */
function declaredRun({
  workflow,
  runId,
  sha,
  attempt,
  progress,
  conclusion,
}: WorkflowFacts): WorkflowFacts {
  return {
    workflow,
    runId,
    sha,
    attempt,
    progress,
    conclusion,
  };
}

/** Serialize the part of the evidence that has no column of its own. */
function factsText({ state, runs }: Evidence) {
  return JSON.stringify({
    state,
    runs: runs.map(declaredRun),
  });
}

/** Add the first evidence of a run. The answer is false if the run already has a row. */
const insertEvidence = Effect.fn(function* (key: EvidenceKey, write: EvidenceWrite) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, ruleId, apiRoot, repositoryId, object, runId } = key;

  const { sequence, digest, evidence } = write;

  const added = yield* sql`insert into tessera_trigger_evidence(
      project_id,rule_id,api_root,repository_id,object,run_id,head,digest,facts,sequence)
    values(${projectId},${ruleId},${apiRoot},${repositoryId},${object},${runId},
      ${evidence.head},${digest},${factsText(evidence)}::jsonb,${sequence}::bigint)
    on conflict(project_id,rule_id,api_root,repository_id,object,run_id) do nothing
    returning run_id`;

  return added.length !== 0;
});

/** Name the read and the content of a stored evidence. */
type EvidenceMark = Pick<
  EvidenceWrite,
  /** The number orders the reads. */
  | "sequence"
  /** The digest recognizes equal evidence. */
  | "digest"
>;

/** Read the mark of a stored evidence and keep every other writer from its row. */
const lockEvidence = Effect.fn(function* (key: EvidenceKey) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<EvidenceMark>`select sequence::float8 as sequence,digest
    from tessera_trigger_evidence
    where ${ofKey(sql, key)} and run_id=${key.runId}
    for update`;

  return yield* requireRow(rows);
});

/** Judge a write. The order of the reads decides, not the order of the writes. */
function judgeEvidence(stored: EvidenceMark, { sequence, digest }: EvidenceMark): EvidenceAnswer {
  if (sequence <= stored.sequence) {
    return "late";
  }

  return digest === stored.digest ? "same" : "recorded";
}

/** Move the read number and the read time of a locked row. The time of its observation stays. */
const moveSequence = Effect.fn(function* (key: EvidenceKey, { sequence }: EvidenceWrite) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_trigger_evidence
    set sequence=${sequence}::bigint,read_at=clock_timestamp()
    where ${ofKey(sql, key)} and run_id=${key.runId}`;
});

/** Replace the evidence of a locked row. */
const replaceEvidence = Effect.fn(function* (key: EvidenceKey, write: EvidenceWrite) {
  const sql = yield* SqlClient.SqlClient;

  const { sequence, digest, evidence } = write;

  yield* sql`update tessera_trigger_evidence
    set head=${evidence.head},digest=${digest},facts=${factsText(evidence)}::jsonb,
      sequence=${sequence}::bigint,observed_at=clock_timestamp(),read_at=clock_timestamp()
    where ${ofKey(sql, key)} and run_id=${key.runId}`;
});

/** Compare a write with the row that the run already has, and apply the answer. */
const updateEvidence = Effect.fn(function* (key: EvidenceKey, write: EvidenceWrite) {
  const stored = yield* lockEvidence(key);

  const answer = judgeEvidence(stored, write);

  if (answer === "same") {
    yield* moveSequence(key, write);
  }

  if (answer === "recorded") {
    yield* replaceEvidence(key, write);
  }

  return answer;
});

/** Store the evidence of one read. */
const storeEvidence = Effect.fn(function* (key: EvidenceKey, write: EvidenceWrite) {
  // The insert waits for a concurrent first write, so the row exists for the lock afterwards.
  const isFirst = yield* insertEvidence(key, write);

  if (isFirst) {
    const answer: EvidenceAnswer = "recorded";

    return answer;
  }

  return yield* updateEvidence(key, write);
});

/**
 * Save what a refresh found for one linked run. Only the declared fields of the evidence are stored.
 * @param key Rule, object and linked run.
 * @param write Evidence with its digest and the number of its read.
 * @returns What the write changed.
 */
export function recordEvidence(key: EvidenceKey, write: EvidenceWrite): StoreStep<EvidenceAnswer> {
  return commitStep(storeEvidence(key, write));
}

/** Validate the facts of one row and build the entry that a reader receives. */
const evidenceFrom = Effect.fn(function* ({ facts, ...row }: EvidenceRow) {
  const { runs } = yield* requireShape(decodeFacts(facts));

  const evidence: StoredEvidence = {
    ...row,
    runs,
  };

  return evidence;
});

/** Read the evidence of one run in a fixed order. */
const selectEvidence = Effect.fn(function* (projectId: string, runId: string) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<EvidenceRow>`select rule_id as "ruleId",api_root as "apiRoot",
      repository_id as "repositoryId",object,run_id as "runId",head,facts,
      floor(extract(epoch from observed_at)*1000)::float8 as "observedAt"
    from tessera_trigger_evidence
    where project_id=${projectId} and run_id=${runId}
    order by rule_id,api_root,repository_id,object`;

  return yield* Effect.forEach(rows, evidenceFrom);
});

/**
 * Read the last evidence of one run.
 * @param projectId Project of the run.
 * @param runId Run whose evidence is read.
 * @returns One entry for each rule and object that refreshed the run.
 */
export function readEvidence(
  projectId: string,
  runId: string,
): StoreStep<readonly StoredEvidence[]> {
  return commitStep(selectEvidence(projectId, runId));
}

/** Match the receipts of the reviews that Tessera published in one repository. */
function publishedIn(
  sql: SqlClient.SqlClient,
  projectId: string,
  { apiRoot, repositoryId }: RepositoryKey,
) {
  return sql`project_id=${projectId} and receipt->>'result'='published'
    and receipt->'destination'->>'apiRoot'=${apiRoot}
    and receipt->'destination'->>'repositoryId'=${repositoryId}`;
}

/** Receive the ID of one linked run. */
type LinkedRow = Pick<
  EvidenceKey,
  /** The query names the project and the change. */
  "runId"
>;

/** Read the ID of a run from its row. */
function runIdOf({ runId }: LinkedRow) {
  return runId;
}

/** Read the runs behind the receipts of one change. */
const selectLinkedRuns = Effect.fn(function* (projectId: string, change: ChangeKey) {
  const sql = yield* SqlClient.SqlClient;

  // A receipt without an observed review has no number here, so it matches no change.
  const rows = yield* sql<LinkedRow>`select distinct run_id as "runId"
    from tessera_review_requests
    where ${publishedIn(sql, projectId, change)}
      and receipt->'observed'->'review'->>'number'=${String(change.number)}
    order by "runId"`;

  return rows.map(runIdOf);
});

/**
 * Find the runs that published a change. Only a stored receipt links a run, never a text of the host.
 * @param projectId Project of the runs.
 * @param change Change in its target repository.
 * @returns Each run ID once, ordered by the ID.
 */
export function linkedRuns(projectId: string, change: ChangeKey): StoreStep<readonly string[]> {
  return commitStep(selectLinkedRuns(projectId, change));
}

/** Receive the number of one linked change. */
type ChangeRow = Pick<
  ChangeKey,
  /** The query names the repository. */
  "number"
>;

/** Read the number of a change from its row. */
function numberOf({ number }: ChangeRow) {
  return number;
}

/** Read the published changes, the ones that nobody looked at for the longest time first. */
const selectLinkedChanges = Effect.fn(function* (
  projectId: string,
  repository: RepositoryKey,
  count: number,
) {
  const sql = yield* SqlClient.SqlClient;

  const { apiRoot, repositoryId } = repository;

  // The latest look counts, so the old row of a removed rule does not hold a change in front. A
  // decision counts as well, since a closed or unreadable change never gets evidence. The function
  // greatest() skips a missing time and is null only if both are missing.
  const rows = yield* sql<ChangeRow>`select change.number::float8 as number
    from (select distinct (receipt->'observed'->'review'->>'number')::bigint as number
      from tessera_review_requests
      where ${publishedIn(sql, projectId, repository)}
        and receipt->'observed'->'review'->>'number' is not null) as change
    order by greatest(
        (select max(evidence.read_at) from tessera_trigger_evidence evidence
          where evidence.project_id=${projectId} and evidence.api_root=${apiRoot}
            and evidence.repository_id=${repositoryId}
            and evidence.object='change/'||change.number::text),
        (select max(decision.recorded_at) from tessera_trigger_decisions decision
          where decision.project_id=${projectId} and decision.api_root=${apiRoot}
            and decision.repository_id=${repositoryId}
            and decision.object='change/'||change.number::text)) nulls first,
      change.number
    limit ${count}::int`;

  return rows.map(numberOf);
});

/**
 * List the changes of a repository that runs of the project published. An accepted write of evidence
 * and a recorded decision of any rule both count as a look at the change.
 * @param projectId Project of the runs.
 * @param repository Target repository of the changes.
 * @param count Largest number of changes to return.
 * @returns Each number once. Changes that nobody looked at come first, then the longest wait. Equal
 * waits are ordered by the number.
 */
export function linkedChanges(
  projectId: string,
  repository: RepositoryKey,
  count: number,
): StoreStep<readonly number[]> {
  return commitStep(selectLinkedChanges(projectId, repository, count));
}

/** Add one row to the log. The type allows undeclared fields, so each column is named. */
const insertDecision = Effect.fn(function* (decision: NewDecision) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, ruleId, apiRoot, repositoryId, object, outcome, reason, runId } = decision;

  yield* sql`insert into tessera_trigger_decisions(
      project_id,rule_id,api_root,repository_id,object,outcome,reason,run_id)
    values(${projectId},${ruleId},${apiRoot},${repositoryId},${object},
      ${outcome},${reason},${runId})`;
});

/** Record what was decided about an object. Earlier decisions about the same object stay. */
export function recordDecision(decision: NewDecision): StoreStep<void> {
  return commitStep(insertDecision(decision));
}

/** Read the newest decisions of one project. */
const selectDecisions = Effect.fn(function* (projectId: string, count: number) {
  const sql = yield* SqlClient.SqlClient;

  // Two rows can have the same time, so only the ID gives the order.
  return yield* sql<StoredDecision>`select rule_id as "ruleId",api_root as "apiRoot",
      repository_id as "repositoryId",object,outcome,reason,run_id as "runId",
      floor(extract(epoch from recorded_at)*1000)::float8 as "recordedAt"
    from tessera_trigger_decisions
    where project_id=${projectId}
    order by id desc
    limit ${count}::int`;
});

/**
 * Read the log of one project.
 * @param projectId Project whose decisions are read.
 * @param count Largest number of decisions to return.
 * @returns The decisions, newest first.
 */
export function readDecisions(
  projectId: string,
  count: number,
): StoreStep<readonly StoredDecision[]> {
  return commitStep(selectDecisions(projectId, count));
}

/** Read the executions of the named runs. */
const selectExecutions = Effect.fn(function* (projectId: string, runIds: readonly string[]) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<RunExecution>`select run_id as "runId",execution_id as "executionId"
    from tessera_executions
    where project_id=${projectId}
      and run_id in (select jsonb_array_elements_text(${JSON.stringify(runIds)}::jsonb))
    order by run_id,execution_id`;
});

/**
 * List the executions of some runs in any status.
 * @param projectId Project of the runs.
 * @param runIds Runs to look for. An unknown one adds nothing.
 * @returns The executions, ordered by run and then by execution.
 */
export function runExecutions(
  projectId: string,
  runIds: readonly string[],
): StoreStep<readonly RunExecution[]> {
  return commitStep(selectExecutions(projectId, runIds));
}
