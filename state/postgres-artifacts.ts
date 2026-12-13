import { createHash } from "node:crypto";
import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Command } from "../core/vocabulary.ts";

const { actorId, projectId } = Command.members[0].fields;
const Principal = S.Struct({ actorId, projectId });
type Principal = typeof Principal.Encoded;
const Digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));
const Reference = S.Struct({ ownerId: actorId, digest: Digest });
/** Content identity under an owner in the authenticated project. */
export type Reference = typeof Reference.Encoded;
export const decodeEvidence = S.decodeUnknownEffect(S.Array(Reference), {
  onExcessProperty: "error",
});

class EvidenceUnavailable extends Data.TaggedError("EvidenceUnavailable") {}

/** Store already redacted bytes for a trusted principal. Retention is a minimum in seconds. */
export const storeArtifact = Effect.fn(function* (
  principal: Principal,
  bytes: Uint8Array,
  seconds: number,
) {
  const { projectId, actorId: ownerId } = yield* S.decodeUnknownEffect(Principal)(principal);
  yield* S.decodeUnknownEffect(S.Int.check(S.isBetween({ minimum: 0, maximum: 2147483647 })))(
    seconds,
  );

  const content = Buffer.from(bytes);
  const digest = createHash("sha256").update(content).digest("hex");
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_artifacts values(${projectId},${ownerId},${digest},${content},
 clock_timestamp()+make_interval(secs=>${seconds}))
 on conflict(project_id,owner_id,digest) do update
 set retain_until=greatest(tessera_artifacts.retain_until,excluded.retain_until)`;

  return { ownerId, digest };
});

/** Only the authenticated owner can grant or revoke access to their object. */
export const setReader = Effect.fn(function* (
  owner: Principal,
  hash: string,
  reader: string,
  allow: boolean,
) {
  const { projectId, actorId: ownerId } = yield* S.decodeUnknownEffect(Principal)(owner);
  const digest = yield* S.decodeUnknownEffect(Digest)(hash);
  const target = yield* S.decodeUnknownEffect(actorId)(reader);
  const sql = yield* SqlClient.SqlClient;

  if (allow === true) {
    yield* sql`insert into tessera_readers values(${projectId},${ownerId},${digest},${target}) on conflict do nothing`;
    return;
  }

  yield* sql`delete from tessera_readers where project_id=${projectId} and owner_id=${ownerId}
 and digest=${digest} and actor_id=${target}`;
});

const verify = Effect.fn(function* (principal: Principal, ref: Reference, includeBytes: boolean) {
  const sql = yield* SqlClient.SqlClient;
  const { actorId, projectId } = principal;
  const { ownerId, digest } = ref;

  // Match collection's object-before-grant lock order. Never return bytes before authorization.
  const locked = yield* sql`select 1 from tessera_artifacts where project_id=${projectId}
    and owner_id=${ownerId} and digest=${digest} for share`;
  if (!locked.length) return yield* new EvidenceUnavailable();

  // Hold shared grants through the journal commit so revocation has a definite order.
  if (actorId !== ownerId) {
    const grants = yield* sql`select 1 from tessera_readers where project_id=${projectId}
   and owner_id=${ownerId} and digest=${digest} and actor_id=${actorId} for share`;
    if (!grants.length) return yield* new EvidenceUnavailable();
  }

  const [row] = yield* sql<{
    content: Buffer | null;
  }>`select case when ${includeBytes} then content end as content
 from tessera_artifacts where project_id=${projectId} and owner_id=${ownerId}
 and digest=${digest} and encode(sha256(content),'hex')=digest`;

  if (!row) return yield* new EvidenceUnavailable();

  return row.content;
});

/** Missing, corrupt and unauthorized objects have the same public failure. */
export const readArtifact = Effect.fn(function* (principal: Principal, ref: Reference) {
  const who = yield* S.decodeUnknownEffect(Principal)(principal);
  const key = yield* S.decodeUnknownEffect(Reference)(ref);
  const sql = yield* SqlClient.SqlClient;

  const bytes = yield* sql.withTransaction(verify(who, key, true));
  if (!bytes) return yield* new EvidenceUnavailable();

  return bytes;
});

type Run = Principal & { readonly runId: string };

/** Inside the journal transaction, recheck all mandatory inputs, including prior pins. */
export const requireEvidence = Effect.fn(function* (run: Run, required: readonly Reference[]) {
  const sql = yield* SqlClient.SqlClient;
  const prior =
    yield* sql<Reference>`select distinct owner_id as "ownerId",digest from tessera_evidence
 where project_id=${run.projectId} and run_id=${run.runId}`;

  for (const ref of [...prior, ...required]) yield* verify(run, ref, false);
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

const reclaim = Effect.fn(function* ({ projectId, actorId }: Principal) {
  const sql = yield* SqlClient.SqlClient;
  const expired = yield* sql<{ digest: string }>`select digest from tessera_artifacts
 where project_id=${projectId} and owner_id=${actorId} and retain_until<=clock_timestamp()
 for update skip locked`;
  if (!expired.length) return [];

  // A publisher may have committed between the first snapshot and lock acquisition.
  const keys = expired.map((row) => row.digest);
  const removed = yield* sql<{ digest: string }>`delete from tessera_artifacts a
 where project_id=${projectId} and owner_id=${actorId} and digest in (select jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))
 and not exists(select 1 from tessera_evidence e where e.project_id=a.project_id
 and e.owner_id=a.owner_id and e.digest=a.digest) returning digest`;

  return removed.map((row) => row.digest);
});

/** Reclaim only expired, unpinned objects belonging to this authenticated owner. */
export const collectArtifacts = Effect.fn(function* (owner: Principal) {
  const principal = yield* S.decodeUnknownEffect(Principal)(owner);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(reclaim(principal));
});
