import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Key, LaunchInput } from "../core/guided.ts";
import { Command } from "../core/vocabulary.ts";
import { sha256 } from "../digest.ts";
import { issueTarget, SavedIssue, type IssueTarget } from "../memory/repository-issue.ts";

/** Reject undeclared fields, because a dropped one would hide a changed record. */
const strict = {
  onExcessProperty: "error",
} as const;

/** Use the identifier schemas of the command that starts a run. */
const { actorId, requestId } = Command.members[0].fields;

/** Name the command that started a run, together with the profile that it launched. */
const RunStart = S.Struct({
  /** Identify who started the run. */
  actorId,

  /** Identify the request that started it. */
  requestId,

  /** Name the launched profile, even if the request named none. */
  profile: LaunchInput.fields.snapshot.fields.name,
});

/** Identify the execution that a source belongs to. */
type ExecutionKey = typeof Key.Encoded;

/** Describe the source of one execution. */
type RunSource = ExecutionKey &
  typeof RunStart.Encoded & {
    /** Supply the captured issue. */
    readonly source: SavedIssue;
  };

/** Receive one stored source before it is checked. */
type SourceRow = typeof RunStart.Encoded & {
  /** Receive the captured issue, whose text can be removed on request. */
  readonly source:
    /** The bytes as they were stored. The driver does not return a `Buffer`. */
    | Uint8Array
    /** The text was removed, and the rest of the row stays. */
    | null;

  /** Receive the digest that was stored with the bytes. A removal keeps it. */
  readonly digest: string;
};

/** Explain why the source of a run cannot be read, without quoting any part of it. */
export class RunSourceRefused extends Data.TaggedError("RunSourceRefused")<{
  /** Receive a stable category for the refusal. */
  readonly reason:
    /** The execution has no source, and no stored start names an issue for it. */
    | "Absent"
    /**
     * The record is missing although the start named an issue, its digest or form is wrong, or the
     * approval accepted another record.
     */
    | "Damaged"
    /** The text was removed on request. The start, the version and the digest are still stored. */
    | "Removed";
}> {}

/** Validate the facts of a start, and reject fields that it does not declare. */
const decodeStart = S.decodeUnknownEffect(RunStart, strict);

/** Validate the keys of the listed runs. */
const decodeKeys = S.decodeUnknownEffect(S.Array(Key), strict);

/** Validate the stored text of a captured issue as strictly as `decodeSavedIssue`. */
const decodeSource = S.decodeUnknownEffect(S.fromJsonString(SavedIssue), strict);

/** Report an execution without a source. */
function absentSource() {
  return new RunSourceRefused({
    reason: "Absent",
  });
}

/** Report a lost or changed record. The decoding error is dropped, because it can quote it. */
function damagedSource() {
  return new RunSourceRefused({
    reason: "Damaged",
  });
}

/** Report a text that was removed on request. */
function removedSource() {
  return new RunSourceRefused({
    reason: "Removed",
  });
}

/**
 * Report an execution without a stored source: `Damaged` if its start named an issue, otherwise
 * `Absent`.
 */
export function missingSource(namedIssue: boolean) {
  // A deleted row must not read as "no issue", or the run goes on without a check of its issue.
  return namedIssue ? damagedSource() : absentSource();
}

/** Tell whether a stored start of the execution named an issue. */
export const startedWithIssue = Effect.fn(function* ({
  projectId,
  runId,
  executionId,
}: ExecutionKey) {
  const sql = yield* SqlClient.SqlClient;

  // Only a start that named an issue has this text field in its stored command.
  const starts = yield* sql`
    select 1 from tessera_client_commands
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}
    and jsonb_typeof(command->'issue')='string'
    limit 1`;

  return starts.length > 0;
});

/** Refuse an execution whose source was looked for and not found. */
const refuseMissingSource = Effect.fn(function* (key: ExecutionKey) {
  const namedIssue = yield* startedWithIssue(key);

  return yield* missingSource(namedIssue);
});

/** Detect bytes that are not the recorded ones. */
function isAltered(content: Uint8Array, digest: string) {
  return sha256(content) !== digest;
}

/**
 * Store the captured issue of one execution. Call it in the transaction that creates the execution,
 * so that neither exists without the other. A second source and a missing execution both fail.
 */
export const recordRunSource = Effect.fn(function* (run: RunSource) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId, actorId, requestId, profile, source } = run;

  const { binding, issue, contentVersion } = source;

  const { installation, repositoryId, number } = issueTarget(binding, issue.number);

  const content = Buffer.from(JSON.stringify(source));

  yield* sql`insert into tessera_run_sources(
    project_id,run_id,execution_id,actor_id,request_id,profile,
    installation,repository_id,issue_id,issue_number,content_version,source,source_digest)
    values(${projectId},${runId},${executionId},${actorId},${requestId},${profile},
    ${installation},${repositoryId},${issue.id},${number},${contentVersion},
    ${content},${sha256(content)})`;
});

/**
 * Load who started an execution from an issue. Without a source it fails as `Absent`, or as
 * `Damaged` if the start named an issue.
 */
export const loadRunStart = Effect.fn(function* ({ projectId, runId, executionId }: ExecutionKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql`
    select actor_id as "actorId",request_id as "requestId",profile from tessera_run_sources
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;

  if (!row) {
    return yield* refuseMissingSource({
      projectId,
      runId,
      executionId,
    });
  }

  return yield* decodeStart(row).pipe(Effect.mapError(damagedSource));
});

/** Require the record that the accepted approval of an execution names. Without one, any passes. */
const requireApprovedContent = Effect.fn(function* (
  { projectId, runId, executionId }: ExecutionKey,
  { contentVersion }: SavedIssue,
  digest: string,
) {
  const sql = yield* SqlClient.SqlClient;

  // An approval without a version accepted no issue, so it refuses no source. One with a version and
  // no digest does not say which record it accepted, so it refuses every source.
  const others = yield* sql`
    select 1 from tessera_client_commands
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}
    and command->>'action'='approve' and not denied and content_version is not null
    and (content_version<>${contentVersion} or source_digest is distinct from ${digest})
    limit 1`;

  if (others.length) {
    return yield* damagedSource();
  }
});

/**
 * Load the captured issue of an execution together with its start and the digest of its stored bytes.
 * An execution whose start named no issue fails as `Absent`, and a text that was removed on request
 * as `Removed`. A record that is missing although the start named an issue, that does not match its
 * digest or its form, or that is not the approved one fails as `Damaged`.
 */
export const loadRunSource = Effect.fn(function* ({ projectId, runId, executionId }: ExecutionKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<SourceRow>`
    select actor_id as "actorId",request_id as "requestId",profile,source,source_digest as digest
    from tessera_run_sources
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;

  if (!row) {
    return yield* refuseMissingSource({
      projectId,
      runId,
      executionId,
    });
  }

  const { actorId, requestId, profile, source: content, digest } = row;

  if (content === null) {
    return yield* removedSource();
  }

  if (isAltered(content, digest)) {
    return yield* damagedSource();
  }

  const start = yield* decodeStart({
    actorId,
    requestId,
    profile,
  }).pipe(Effect.mapError(damagedSource));

  const source = yield* decodeSource(Buffer.from(content).toString("utf8")).pipe(
    Effect.mapError(damagedSource),
  );

  // The digest proves only that the row is consistent, since a replaced one brings its own digest.
  yield* requireApprovedContent(
    {
      projectId,
      runId,
      executionId,
    },
    source,
    digest,
  );

  return {
    ...start,
    source,
    digest,
  };
});

/** List the executions that started from one issue, in the order of their creation. */
export const listIssueRuns = Effect.fn(function* (projectId: string, target: IssueTarget) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`
    select project_id as "projectId",run_id as "runId",execution_id as "executionId"
    from tessera_run_sources
    where project_id=${projectId} and installation=${target.installation}
    and repository_id=${target.repositoryId} and issue_number=${target.number}
    order by created_at,run_id,execution_id`;

  return yield* decodeKeys(rows);
});
