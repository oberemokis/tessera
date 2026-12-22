import { sha256 } from "../digest.ts";
import { Data, Effect, Schema as S } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { ArtifactReference, Command } from "../core/vocabulary.ts";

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

/** Delete the owner's expired, unlocked, unpinned artifacts and return their digests. */
const reclaim = Effect.fn(function* ({ projectId, actorId }: Principal) {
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

  return artifactDigests(removed);
});

/** Reclaim only expired, unpinned objects belonging to this authenticated owner. */
export const collectArtifacts = Effect.fn(function* (owner: Principal) {
  const principal = yield* decodePrincipal(owner);

  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(reclaim(principal));
});
