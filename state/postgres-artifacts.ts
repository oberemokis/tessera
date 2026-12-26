import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../digest.ts";
import { Data, Effect, Option, Schema as S } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import {
  ArtifactReference,
  AttemptId,
  Command,
  ExecutionId,
  OperationId,
  RunId,
} from "../core/vocabulary.ts";

const { actorId, projectId } = Command.members[0].fields;

/** Supply an actor identifier and a project identifier for artifact access. */
const Principal = S.Struct({
  /** Identify the actor who owns or requests the artifact. */
  actorId,
  /** Specify the project that scopes artifact ownership and reader access. */
  projectId,
});

/** Provide both actor and project identifiers for an owner or reader. */
type Principal = typeof Principal.Encoded;

/** Retain bytes for a whole number of seconds representable by PostgreSQL's signed integer. */
const RetentionSeconds = S.Int.check(
  S.isBetween({
    minimum: 0,
    maximum: 2147483647,
  }),
);

/** Validate principal fields before acquiring a database connection. */
const decodePrincipal = S.decodeUnknownEffect(Principal);

/** Reject negative, fractional or oversized minimum retention times. */
const decodeRetention = S.decodeUnknownEffect(RetentionSeconds);

/** Validate an owner's digest independently of the target reader. */
const decodeDigest = S.decodeUnknownEffect(ArtifactReference.fields.digest);

/** Validate a prospective reader using the command actor contract. */
const decodeReader = S.decodeUnknownEffect(actorId);

/** Accept the same evidence key for reads and settled handoffs. */
const decodeReference = S.decodeUnknownEffect(ArtifactReference);

/** Content identity under an owner in the authenticated project. */
export type Reference = typeof ArtifactReference.Encoded;

/** Fail on any malformed evidence reference or undeclared reference field. */
export const decodeEvidence = S.decodeUnknownEffect(S.Array(ArtifactReference), {
  onExcessProperty: "error",
});

/** Callers receive the same failure for missing, corrupt, or unauthorized evidence. */
class EvidenceUnavailable extends Data.TaggedError("EvidenceUnavailable") {}

/** Store already redacted bytes for a trusted principal. Retention is a minimum in seconds. */
export const storeArtifact = Effect.fn(function* (
  principal: Principal,
  bytes: Uint8Array,
  seconds: number,
) {
  const { projectId, actorId: ownerId } = yield* decodePrincipal(principal);

  yield* decodeRetention(seconds);

  const content = Buffer.from(bytes);

  const digest = sha256(content);

  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_artifacts values(${projectId},${ownerId},${digest},${content},
 clock_timestamp()+make_interval(secs=>${seconds}))
 on conflict(project_id,owner_id,digest) do update
 set retain_until=greatest(tessera_artifacts.retain_until,excluded.retain_until)`;

  return {
    ownerId,
    digest,
  };
});

/** Only the authenticated owner can grant or revoke access to their object. */
export const setReader = Effect.fn(function* (
  owner: Principal,
  hash: string,
  reader: string,
  allow: boolean,
) {
  const { projectId, actorId: ownerId } = yield* decodePrincipal(owner);

  const digest = yield* decodeDigest(hash);

  const target = yield* decodeReader(reader);

  const sql = yield* SqlClient.SqlClient;

  if (allow === true) {
    yield* sql`insert into tessera_readers values(${projectId},${ownerId},${digest},${target}) on conflict do nothing`;

    return;
  }

  yield* sql`delete from tessera_readers where project_id=${projectId} and owner_id=${ownerId}
 and digest=${digest} and actor_id=${target}`;
});

/** Owners can read their own objects without a separate, revocable reader grant. */
function needsReaderGrant(actor: Principal["actorId"], owner: Reference["ownerId"]) {
  return actor !== owner;
}

/**
 * Share the lock order and digest check for reads and publication.
 * @param sql - SQL client belonging to the caller's transaction.
 * @returns Content and verification operations that acquire fresh locks for each reference.
 */
function createArtifactReader(sql: SqlClient.SqlClient) {
  /** Keep the object stable while permissions and the stored digest are checked. */
  function lockObject(projectId: string, ownerId: string, digest: string) {
    return sql`select 1 from tessera_artifacts where project_id=${projectId}
    and owner_id=${ownerId} and digest=${digest} for share`;
  }

  /** Hold an existing reader grant until the transaction commits or rolls back. */
  function lockReader(projectId: string, ownerId: string, digest: string, actorId: string) {
    return sql`select 1 from tessera_readers where project_id=${projectId}
   and owner_id=${ownerId} and digest=${digest} and actor_id=${actorId} for share`;
  }

  /** Each query checks the stored digest; publication need not transfer the bytes. */
  function verifiedContent(
    projectId: string,
    ownerId: string,
    digest: string,
    projection: Statement.Fragment,
  ) {
    return sql<{
      /** Return bytes only to a caller requesting content. */
      content:
        /** Bytes from an authorized object whose digest matches. */
        | Buffer
        /** Verification alone never discloses the object. */
        | null;
    }>`select ${projection} as content
   from tessera_artifacts where project_id=${projectId} and owner_id=${ownerId}
   and digest=${digest} and encode(sha256(content),'hex')=digest`;
  }

  /**
   * Require the object, the current grant and an intact digest in this order.
   * @param principal - The authenticated reader.
   * @param ref - The owner's evidence key.
   * @param projection - A fixed SQL fragment chosen by the local operation.
   * @returns The requested content or null, failing uniformly when evidence is unavailable.
   */
  function* check(principal: Principal, ref: Reference, projection: Statement.Fragment) {
    const { actorId, projectId } = principal;
    const { ownerId, digest } = ref;

    // Match collection's object-before-grant lock order. Never return bytes before authorization.
    const locked = yield* lockObject(projectId, ownerId, digest);
    if (!locked.length) {
      return yield* new EvidenceUnavailable();
    }

    // Hold shared grants through the journal commit so revocation has a definite order.
    if (needsReaderGrant(actorId, ownerId)) {
      const grants = yield* lockReader(projectId, ownerId, digest, actorId);
      if (!grants.length) {
        return yield* new EvidenceUnavailable();
      }
    }

    const [row] = yield* verifiedContent(projectId, ownerId, digest, projection);
    if (!row) {
      return yield* new EvidenceUnavailable();
    }

    return row.content;
  }

  /** Transfer verified bytes only after both locks are held. */
  const read = Effect.fn(function* (principal: Principal, ref: Reference) {
    return yield* check(principal, ref, sql`content`);
  });

  /** Publications need proof of readability without loading the binary payload. */
  const verify = Effect.fn(function* (principal: Principal, ref: Reference) {
    yield* check(principal, ref, sql`null`);
  });

  return {
    read,
    verify,
  };
}

/** Missing, corrupt and unauthorized objects have the same public failure. */
export const readArtifact = Effect.fn(function* (principal: Principal, ref: Reference) {
  const who = yield* decodePrincipal(principal);

  const key = yield* decodeReference(ref);

  const sql = yield* SqlClient.SqlClient;

  const reader = createArtifactReader(sql);

  const bytes = yield* sql.withTransaction(reader.read(who, key));
  if (!bytes) {
    return yield* new EvidenceUnavailable();
  }

  return bytes;
});

/** Supply actor, project, and run identifiers to verify or pin evidence. */
type Run = Principal & {
  /** Specify which run within the project requires the evidence. */
  readonly runId: string;
};

/** Inside the journal transaction, recheck all mandatory inputs, including prior pins. */
export const requireEvidence = Effect.fn(function* (run: Run, required: readonly Reference[]) {
  const sql = yield* SqlClient.SqlClient;

  const prior =
    yield* sql<Reference>`select distinct owner_id as "ownerId",digest from tessera_evidence
 where project_id=${run.projectId} and run_id=${run.runId}`;

  const reader = createArtifactReader(sql);

  // Replay with no new inputs still relies on grants for every prior pin.
  for (const ref of [...prior, ...required]) {
    yield* reader.verify(run, ref);
  }
});

/**
 * Prove inside the caller's transaction that an actor can still read exactly these objects. Unlike
 * requireEvidence this leaves the prior pins of a run alone. The locks last until the transaction
 * ends, so a revocation or a collection takes effect either before the proof or after the commit.
 * @param principal Actor whose access counts, with the project that holds the objects.
 * @param required References to prove, in the order in which they are locked.
 */
export const requireReadable = Effect.fn(function* (
  principal: Principal,
  required: readonly Reference[],
) {
  const sql = yield* SqlClient.SqlClient;

  const reader = createArtifactReader(sql);

  for (const ref of required) {
    yield* reader.verify(principal, ref);
  }
});

/** Tie the verified inputs to the newly inserted journal row before commit. */
export const pinEvidence = Effect.fn(function* (
  run: Run,
  sequence: number,
  required: readonly Reference[],
) {
  const sql = yield* SqlClient.SqlClient;

  for (const { ownerId, digest } of required) {
    yield* sql`insert into tessera_evidence values(${run.projectId},${run.runId},${sequence},${ownerId},${digest})
  on conflict do nothing`;
  }
});

/** A digest selected for collection or returned by a successful deletion. */
type ArtifactKey = {
  /** The content address is scoped to the current project and owner. */
  digest: string;
};

/** Use the artifact's content address without its SQL column wrapper. */
function artifactDigest(row: ArtifactKey) {
  return row.digest;
}

/**
 * Project a collection query onto its ordered digest list.
 * @param rows The locked candidates or the rows actually deleted.
 * @returns Digests in database order, without filtering or deduplication.
 */
function artifactDigests(rows: readonly ArtifactKey[]) {
  return rows.map(artifactDigest);
}

/**
 * Mark the owner's imports of removed bytes as expired, inside the collection's transaction.
 * @param owner Principal who owned the bytes.
 * @param removed Digests of the deleted artifacts. An empty list changes nothing.
 */
const expireImports = Effect.fn(function* (
  { projectId, actorId }: Principal,
  removed: readonly string[],
) {
  if (!removed.length) {
    return;
  }

  const sql = yield* SqlClient.SqlClient;

  // Equal bytes can be stored again under the same digest. An expired import must not come back
  // with them.
  yield* sql`update tessera_imports set expired=true
 where project_id=${projectId} and owner_id=${actorId}
 and digest in (select jsonb_array_elements_text(${JSON.stringify(removed)}::jsonb))`;
});

/**
 * Delete the owner's expired, unlocked, unpinned artifacts and expire their imports.
 * @param owner Principal whose artifacts are collected.
 * @returns The digests of the deleted artifacts.
 */
const reclaim = Effect.fn(function* (owner: Principal) {
  const { projectId, actorId } = owner;

  const sql = yield* SqlClient.SqlClient;

  const expired = yield* sql<ArtifactKey>`select digest from tessera_artifacts
 where project_id=${projectId} and owner_id=${actorId} and retain_until<=clock_timestamp()
 for update skip locked`;
  if (!expired.length) {
    return [];
  }

  const keys = artifactDigests(expired);

  // Recheck pins in a fresh snapshot: a publisher could have committed while we acquired the locks.
  const removed = yield* sql<ArtifactKey>`delete from tessera_artifacts a
 where project_id=${projectId} and owner_id=${actorId} and digest in (select jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))
 and not exists(select 1 from tessera_evidence e where e.project_id=a.project_id
 and e.owner_id=a.owner_id and e.digest=a.digest) returning digest`;

  const digests = artifactDigests(removed);

  yield* expireImports(owner, digests);

  return digests;
});

/** Reclaim only expired, unpinned objects belonging to this authenticated owner. */
export const collectArtifacts = Effect.fn(function* (owner: Principal) {
  const principal = yield* decodePrincipal(owner);

  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(reclaim(principal));
});

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Identify the judged candidate here, because storage must not depend on the evaluation module. */
const ImportCandidate = S.Struct({
  /** Supply the nonblank identifier of the candidate's project. */
  project: text,

  /** Supply the candidate's nonblank revision. */
  revision: text,

  /** Supply the lowercase SHA-256 hex digest of the candidate's inputs. */
  inputs: ArtifactReference.fields.digest,
});

/** Record where imported bytes came from and which check they belong to. */
export const ImportRecord = S.Struct({
  /** Supply the OP-prefixed operation that produced the output. It admits only one record. */
  operationId: OperationId,

  /** Supply the RUN-prefixed identifier of the run that contains the operation. */
  runId: RunId,

  /** Supply the EXEC-prefixed identifier of the execution within that run. */
  executionId: ExecutionId,

  /** Supply the ATTEMPT-prefixed identifier of the attempt that issued the operation. */
  attemptId: AttemptId,

  /** Supply the candidate that the check examined. */
  candidate: ImportCandidate,

  /** Supply the nonblank identifier of the tool that ran the check. */
  tool: text,

  /** Supply the lowercase SHA-256 hex digest of the check definition in force at that time. */
  definition: ArtifactReference.fields.digest,

  /**
   * State the role of the output in its check. Use `report` only for the output of a check that the
   * harness started itself. A file from an agent's own tool call is an `attachment`. The database
   * cannot verify this, `evaluateImports` does.
   */
  kind: S.Literals([
    /** The output is the check's own report. */
    "report",
    /** The output accompanies a report and proves nothing by itself. */
    "attachment",
  ]),

  /** Supply the nonblank name of the adapter whose work produced the output. */
  producer: text,

  /** Supply the nonblank name of the host on which the output was read. */
  host: text,

  /** Supply the media type confirmed when the output was read. */
  type: S.Literals([
    /** The bytes hold an image in PNG format. */
    "image/png",
    /** The bytes hold one JSON document. */
    "application/json",
    /** The bytes hold unformatted text. */
    "text/plain",
  ]),

  /** Supply the exact length of the content in bytes. */
  size: S.Int.check(S.isGreaterThanOrEqualTo(0)),

  /** Supply the lowercase SHA-256 hex digest of the content. */
  digest: ArtifactReference.fields.digest,
});

/** Supply an import record with plain strings in place of branded identifiers. */
export type ImportRecord = typeof ImportRecord.Encoded;

/** Fail on a malformed import record or any undeclared field, including nested ones. */
export const decodeImport = S.decodeUnknownEffect(ImportRecord, {
  onExcessProperty: "error",
});

/** Explain why an import stored nothing. */
export class ImportRefused extends Data.TaggedError("ImportRefused")<{
  /** Receive a stable refusal category. */
  readonly reason:
    /** The permit did not allow the import. */
    | "Denied"
    /** The same operation already has a different record. */
    | "Conflict"
    /** The loaded output does not have the recorded size, digest or media type. */
    | "Mismatch"
    /** The caller's transaction is still open, and its rollback could remove a denial. */
    | "Nested";
}> {}

/**
 * Report that the audit entry of an import was not confirmed in time. Treat the import as refused.
 * The entry can be missing.
 */
export class AuditUnavailable extends Data.TaggedError("AuditUnavailable") {}

/** Fail on malformed input or a failed statement, as storing any other artifact does. */
type StoreFailure = Effect.Error<ReturnType<typeof storeArtifact>>;

/** Fail as reading any other artifact does, with one refusal for every unavailable import. */
type ReadFailure = Effect.Error<ReturnType<typeof readArtifact>>;

/** Locate one import within the reader's authenticated project. */
const ImportKey = S.Struct({
  /** Supply the identifier of the actor who owns the import, even when another actor reads it. */
  ownerId: ArtifactReference.fields.ownerId,

  /** Supply the identifier of the operation that produced the output. */
  operationId: OperationId,
});

/** Supply an import key with plain strings in place of branded identifiers. */
type ImportKey = typeof ImportKey.Encoded;

/** Answer at this moment whether the import with this key may be read. */
type ReadPermit = (key: ImportKey) => Effect.Effect<boolean>;

/** Fail on a malformed owner or operation identifier. */
const decodeImportKey = S.decodeUnknownEffect(ImportKey);

/** Fail on a policy name that an audit entry could not show. */
const decodePolicy = S.decodeUnknownEffect(text);

/** Receive an import record together with the owner of its bytes. */
type StoredImport = ImportRecord & {
  /** Receive the identifier of the actor who owns the stored bytes. */
  readonly ownerId: string;
};

/** Receive an import as a reader finds it in the authenticated project. */
type FoundImport = StoredImport & {
  /** Receive the project that stores the import. It is not the project of the candidate. */
  readonly projectId: string;
};

/** Answer at this moment whether exactly this import may be stored. */
export type ImportPermit = (request: StoredImport) => Effect.Effect<boolean>;

/** Supply an output as its reader delivers it. */
export type LoadedOutput = {
  /** Supply the complete content of the output. */
  readonly bytes: Uint8Array;

  /** Supply the media type that the reader confirmed for these bytes. */
  readonly type: ImportRecord["type"];
};

/** Receive the columns that lead from an import to its bytes and its origin. */
type ImportRow = {
  /** The digest locates the bytes under the import's owner. */
  digest: string;

  /** The stored record proves nothing until it is decoded. */
  record: unknown;

  /** Collection removed the bytes of this import, even if equal bytes are stored again. */
  expired: boolean;
};

/** Carry a refusing permit past the rollback. It stays private, so no load can fail with it. */
class PermitRefused extends Data.TaggedError("PermitRefused") {}

/** Single out this module's own refusal among the failures of an import. */
function isPermitRefused(error: unknown): error is PermitRefused {
  return error instanceof PermitRefused;
}

/** Ask at this moment whether the caller may proceed. Only true allows it. */
const requirePermit = Effect.fn(function* (permit: Effect.Effect<boolean>) {
  const allowed = yield* permit;

  if (allowed !== true) {
    return yield* new PermitRefused();
  }
});

/**
 * Ask about one import and remember a refusal outside its transaction. An interruption can replace
 * the refusal when the transaction ends, so the failure alone does not show every refusal.
 * @param permit Decides whether the import may be stored.
 * @param request Decoded record of the import and its owner.
 * @returns A check that fails unless the permit allows the import, and whether one has failed.
 */
function watchPermit(permit: ImportPermit, request: StoredImport) {
  let refused = false;

  /** Ask at this moment and note a refusal before the transaction can end. */
  function* askAndRemember() {
    const allowed = yield* permit(request);

    if (allowed !== true) {
      refused = true;
    }

    return allowed;
  }

  /** Let the import proceed only if it is allowed at this moment. */
  function requireAllowed() {
    return requirePermit(Effect.gen(askAndRemember));
  }

  /** Tell whether the permit has refused so far. */
  function wasRefused() {
    return refused;
  }

  return {
    requireAllowed,
    wasRefused,
  };
}

/** Replace a cause that would reveal something about an import with the uniform failure. */
function hideCause() {
  return new EvidenceUnavailable();
}

/**
 * Find the record of one operation inside the caller's transaction.
 * @param projectId Authenticated project of the caller.
 * @param key Owner and operation of the import.
 * @returns The bytes' digest and the decoded record. A missing, expired or undecodable row is
 * unavailable.
 */
const findImport = Effect.fn(function* (projectId: string, { ownerId, operationId }: ImportKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<ImportRow>`select digest,record,expired from tessera_imports
 where project_id=${projectId} and owner_id=${ownerId} and operation_id=${operationId}`;
  if (!row) {
    return yield* new EvidenceUnavailable();
  }

  if (row.expired) {
    return yield* new EvidenceUnavailable();
  }

  const record = yield* decodeImport(row.record).pipe(Effect.mapError(hideCause));

  return {
    digest: row.digest,
    record,
  };
});

/**
 * Lock and check the bytes of a found import inside the caller's transaction.
 * @param principal Authenticated actor who needs access to the bytes.
 * @param key Owner and operation of the import.
 * @param digest Digest of the bytes that the lookup returned.
 */
const verifyImport = Effect.fn(function* (principal: Principal, key: ImportKey, digest: string) {
  const sql = yield* SqlClient.SqlClient;

  const reader = createArtifactReader(sql);

  yield* reader.verify(principal, {
    ownerId: key.ownerId,
    digest,
  });

  // Since the lookup, collection can have removed the bytes and another import stored equal ones.
  // Look again while the lock on the bytes keeps collection out. Do not lock the import row:
  // collection locks the bytes first and then updates the row, so the reverse could deadlock.
  yield* findImport(principal.projectId, key);
});

/**
 * Claim the operation for one record. A concurrent import of the same operation waits here.
 * @param owner Principal who will own the bytes.
 * @param record Decoded record to keep.
 * @returns True after inserting the row, or false when the operation already has one.
 */
const reserveImport = Effect.fn(function* (owner: Principal, record: ImportRecord) {
  const sql = yield* SqlClient.SqlClient;

  const inserted = yield* sql`insert into tessera_imports(
 project_id,owner_id,operation_id,run_id,execution_id,digest,record)
 values(${owner.projectId},${owner.actorId},${record.operationId},${record.runId},
 ${record.executionId},${record.digest},${JSON.stringify(record)}::jsonb)
 on conflict(project_id,owner_id,operation_id) do nothing returning operation_id`;

  return inserted.length > 0;
});

/**
 * Answer a repeated import from what the first one committed, without loading the output again.
 * @param owner Principal who owns the bytes.
 * @param record Decoded record that must equal the present one.
 * @returns The present reference, once its bytes have proved intact.
 */
const repeatImport = Effect.fn(function* (owner: Principal, record: ImportRecord) {
  const key = {
    ownerId: owner.actorId,
    operationId: record.operationId,
  };

  const present = yield* findImport(owner.projectId, key);

  // The database reorders the keys of stored JSON, so compare decoded values and not their text.
  if (!isDeepStrictEqual(present.record, record)) {
    return yield* new ImportRefused({
      reason: "Conflict",
    });
  }

  yield* verifyImport(owner, key, present.digest);

  return {
    ownerId: owner.actorId,
    digest: present.digest,
  };
});

/**
 * Compare a loaded output with the size, digest and media type that its record states. The type is
 * the one its reader confirmed; nothing here derives it from the bytes. The other facts of the
 * record are statements of the trusted caller. The foreign key covers only the run and execution.
 */
function matchesRecord({ bytes, type }: LoadedOutput, record: ImportRecord) {
  return (
    type === record.type && bytes.byteLength === record.size && sha256(bytes) === record.digest
  );
}

/**
 * Load the output of a reserved operation and store it under the owner.
 * @param owner Principal who will own the bytes.
 * @param record Decoded record that states the expected size, digest and media type.
 * @param load Supplies the bytes and their confirmed media type. Its own failure passes through
 * unchanged.
 * @param seconds Minimum retention of the bytes in whole seconds.
 * @returns The owner and digest under which the bytes are stored, once they have proved intact.
 */
function storeOutput<E, R>(
  owner: Principal,
  record: ImportRecord,
  load: Effect.Effect<LoadedOutput, E, R>,
  seconds: number,
) {
  /** Store only an output that matches the record. */
  function* loadAndStore() {
    const loaded = yield* load;

    if (!matchesRecord(loaded, record)) {
      return yield* new ImportRefused({
        reason: "Mismatch",
      });
    }

    const ref = yield* storeArtifact(owner, loaded.bytes, seconds);

    const sql = yield* SqlClient.SqlClient;

    // An object that is already present keeps its content, which can be damaged. A record must not
    // point at bytes that nobody can read.
    yield* createArtifactReader(sql).verify(owner, ref);

    return ref;
  }

  return Effect.gen(loadAndStore);
}

/** State one decision about an import as its audit entry shows it. */
type ImportDecision = {
  /** Supply the outcome of the decision. */
  readonly outcome:
    /** The import was allowed until its last question. */
    | "allowed"
    /** The permit refused at least one question. */
    | "denied";

  /** Supply the name of the policy that decided. */
  readonly policy: string;

  /** Supply the operation of an allowed import. A denial says `redacted` instead. */
  readonly target: string;
};

/** Insert the audit entry of one decision, however long the table is locked. */
const insertDecision = Effect.fn(function* (
  { projectId, actorId }: Principal,
  { outcome, policy, target }: ImportDecision,
) {
  const sql = yield* SqlClient.SqlClient;

  const requestId = `REQUEST-${randomUUID()}`;

  const reason = outcome === "allowed" ? "allow" : "forbidden";

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},'write.import',${target},${policy},'write',
 ${outcome},${reason})`;
});

/** Report an audit entry that was not confirmed in time. */
function reportAuditUnavailable() {
  return Effect.fail(new AuditUnavailable());
}

/**
 * Record one decision about an import within five seconds, or fail with `AuditUnavailable`. The
 * limit also holds where the caller cannot be interrupted.
 * @param owner Principal who asked for the import.
 * @param decision Outcome, policy and target, exactly as the entry shows them.
 */
function auditImport(owner: Principal, decision: ImportDecision) {
  return insertDecision(owner, decision).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: reportAuditUnavailable,
    }),
  );
}

/** Report a refusing permit to the caller as `Denied`. This writes no audit entry. */
function reportDenied() {
  return Effect.fail(
    new ImportRefused({
      reason: "Denied",
    }),
  );
}

/** Return an effect to the interruptibility it had outside the protected region. */
type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Run an import's transaction and record a refusal after its rollback, at most once.
 * @param owner Principal who asked for the import.
 * @param policy Name of the policy that the permit applies.
 * @param transaction Complete import. An interruption can end it while it loads or waits.
 * @param wasRefused Tells whether the permit refused, whatever the transaction's outcome shows.
 * @returns The outcome of the transaction, with a refusing permit reported as `Denied`. A failed
 * or late audit replaces that outcome.
 */
function recordDenials<A, E, R>(
  owner: Principal,
  policy: string,
  transaction: Effect.Effect<A, E | PermitRefused, R>,
  wasRefused: () => boolean,
) {
  /** Let an interruption end the transaction, but not the audit entry that follows it. */
  function runAndRecord(restore: Restore) {
    /** Write the denial after the rollback, then continue with the transaction's own outcome. */
    function* recordRefusal() {
      const outcome = yield* Effect.exit(restore(transaction));

      // This is the only place that writes a denial. The outcome cannot decide it: an interruption
      // during the rollback can replace the refusal or stand beside it. Judging by either reason
      // would miss the entry or write it twice.
      if (wasRefused()) {
        yield* auditImport(owner, {
          outcome: "denied",
          policy,
          // A denial names neither the operation nor its digest.
          target: "redacted",
        });
      }

      return yield* outcome;
    }

    return Effect.gen(recordRefusal).pipe(Effect.catchIf(isPermitRefused, reportDenied));
  }

  return Effect.uninterruptibleMask(runAndRecord);
}

/** Refuse an import inside an open transaction of the same client. Another client's is not seen. */
const requireOutermost = Effect.fn(function* (sql: SqlClient.SqlClient) {
  const outer = yield* Effect.serviceOption(sql.transactionService);

  if (Option.isSome(outer)) {
    return yield* new ImportRefused({
      reason: "Nested",
    });
  }
});

/**
 * Store an output once per operation with the record of its origin. Any failure or interruption
 * leaves neither the record nor the bytes. Another import of the operation waits for this one.
 * A denial is recorded even if the caller is interrupted. The rollback of an outer transaction
 * would remove it, so an import inside one fails with `Nested` before the first question.
 * If the audit entry cannot be written within five seconds, the import fails with
 * `AuditUnavailable`, and the entry can be missing.
 * The bytes have to be free of secrets, because nothing here inspects their content.
 * @param owner Trusted principal who will own the bytes.
 * @param record Origin, check and expected content of the output.
 * @param load Supplies the output's bytes and the media type that its reader confirmed. Its own
 * failure reaches the caller unchanged, unless the right has ended by then.
 * @param seconds Minimum retention of the bytes in whole seconds.
 * @param permit Decides at each question whether the import is allowed. Only true allows it. It
 * receives the decoded record with its owner and has to decide about exactly this operation.
 * @param policy Nonblank name of the policy that the permit applies. Every audit entry states it,
 * but nothing here can verify it.
 * @returns The owner and digest under which the bytes are stored.
 */
export function importArtifact<E, R>(
  owner: Principal,
  record: ImportRecord,
  load: Effect.Effect<LoadedOutput, E, R>,
  seconds: number,
  permit: ImportPermit,
  policy = "client-v1",
): Effect.Effect<
  Reference,
  ImportRefused | AuditUnavailable | StoreFailure | EvidenceUnavailable | E,
  R | SqlClient.SqlClient
> {
  /** Validate every input before a connection is used, then import in one transaction. */
  function* validateAndImport() {
    const principal = yield* decodePrincipal(owner);

    const decoded = yield* decodeImport(record);

    yield* decodeRetention(seconds);

    const policyName = yield* decodePolicy(policy);

    const sql = yield* SqlClient.SqlClient;

    yield* requireOutermost(sql);

    const { requireAllowed, wasRefused } = watchPermit(permit, {
      ...decoded,
      ownerId: principal.actorId,
    });

    /** Reserve the operation, obtain its bytes and record the decision. Ask before each step. */
    function* importInOrder() {
      yield* requireAllowed();

      // memory/continuity.ts locks an execution and then an artifact. The row's foreign key locks
      // the execution too, so the row must precede the bytes. The reverse order could deadlock.
      const reserved = yield* reserveImport(principal, decoded);

      // The reservation may have waited for another import, long enough to lose the right. Without
      // it, the caller must not learn whether that import has a different record.
      yield* requireAllowed();

      /** Store the output of a new operation, or answer from what its first import committed. */
      function* storeOrRepeat() {
        return reserved
          ? yield* storeOutput(principal, decoded, load, seconds)
          : yield* repeatImport(principal, decoded);
      }

      // A failure can reveal something about the stored record, so ask before the caller learns it.
      const ref = yield* Effect.tapError(Effect.gen(storeOrRepeat), requireAllowed);

      // The right can also end during the load or the wait for the bytes. The rollback then undoes
      // the reservation and the store.
      yield* requireAllowed();

      yield* auditImport(principal, {
        outcome: "allowed",
        policy: policyName,
        target: decoded.operationId,
      });

      return ref;
    }

    return yield* recordDenials(
      principal,
      policyName,
      sql.withTransaction(Effect.gen(importInOrder)),
      wasRefused,
    );
  }

  return Effect.gen(validateAndImport);
}

/**
 * Find an import that this reader may see, inside the caller's transaction.
 * @param reader Authenticated principal who asks for the record.
 * @param key Untrusted owner and operation of the import.
 * @param permit Decides whether this import may be read.
 * @returns The record with its project and owner, once the grant and the stored bytes have been
 * checked.
 */
const findReadableImport = Effect.fn(function* (
  reader: Principal,
  key: ImportKey,
  permit: ReadPermit,
) {
  const decoded = yield* decodeImportKey(key).pipe(Effect.mapError(hideCause));

  /** Ask about exactly this import and refuse it like a missing one. */
  function requireReadPermit() {
    return requirePermit(permit(decoded)).pipe(Effect.mapError(hideCause));
  }

  yield* requireReadPermit();

  const { digest, record } = yield* findImport(reader.projectId, decoded);

  // This requires the reader's grant on the bytes. The bytes themselves stay in the database.
  yield* verifyImport(reader, decoded, digest);

  // The locks may have been waited for, long enough to lose the right.
  yield* requireReadPermit();

  return {
    ...record,
    projectId: reader.projectId,
    ownerId: decoded.ownerId,
  };
});

/**
 * Read the record of one import. A reader's grant belongs to the bytes, which several operations
 * can share, so the permit decides about the one operation. This writes no audit entry: the
 * caller audits reads, as `api` does for artifacts.
 * @param reader Authenticated principal who asks for the record.
 * @param key Owner and operation of the import.
 * @param permit Decides whether the import with the given key may be read. Only true allows it.
 * @returns The record with its project and owner, as evaluateImports needs it. Missing, expired,
 * corrupt and unauthorized imports fail alike.
 */
export function readImport(
  reader: Principal,
  key: ImportKey,
  permit: ReadPermit,
): Effect.Effect<FoundImport, ReadFailure, SqlClient.SqlClient> {
  /** Hold the locks on the bytes and the grant until the record has been read. */
  function* readInTransaction() {
    const who = yield* decodePrincipal(reader);

    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(findReadableImport(who, key, permit));
  }

  return Effect.gen(readInTransaction);
}
