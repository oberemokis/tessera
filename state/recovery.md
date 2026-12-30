# Recovering a guided run

Treat every database restore as older than the outside world. Keep it isolated
and on hold, even if its queue is empty. A normal process restart against the
original, uninterrupted store is a different case: the [guided worker](../guided.ts)
can consult its existing cursor and submission fence.

## Take a consistent backup

1. Stop intake, workers, outbox delivery, collectors and workspace cleanup.
   Record outstanding operations before disconnecting clients. A stopped
   worker does not prove a remote session stopped. Preserve the last known
   state and time of observation; mark any gap unknown.
2. Keep a private inventory independent of the database. For each invocation
   retain the DBOS workflow ID, its **initial** ticket (project, run, execution,
   cursor and definition SHA-256), registration digest, application and SDK
   versions, code revision and lockfile. Record task, attempts, operation and
   session IDs, workspace identities, base and candidate revisions, checkpoint
   IDs, expected artifact owners and digests, and delivery cursors. Keep
   credentials in their original secret stores.
3. Dump the entire PostgreSQL database in one snapshot, including `public`
   and `dbos`. This covers the journal, audit, approvals, receipts, outbox,
   frozen definitions, steps, operation bindings, remote writes in
   `tessera_host_operations`, captured issues in `tessera_run_sources`,
   receipts of review requests in `tessera_review_requests` and DBOS history. The
   [artifact store](postgres-artifacts.ts) is in this database: include
   content, grants, expiry and evidence pins together. A hash or an export
   of the journal alone cannot replace the bytes.
4. Save the canonical Git repository and referenced objects, including
   unpushed commits. Preserve uncommitted changes and the index separately.
   Copy retained `checkpoint-<sha256>` files from the verified project state
   directory with their permissions. A [checkpoint](../workspace/checkpoint.ts)
   includes private file contents. Local status JSON is disposable; record
   its cursor for comparison and rebuild it instead of copying it back.
5. Protect the inventory, archive and filesystem copies with owner-only
   permissions and encryption. Record and verify their checksums separately.
   Keep the last known good set until a rehearsal passes. Do not put private
   recovery data in Git, diagnostics or issue comments.

Example with PostgreSQL 18 tools, preconfigured private connection services,
a fresh private backup directory and no passwords on the command line:

```sh
set -eu
umask 077
PGSERVICE=tessera_source pg_dump -Fc -f tessera.dump
pg_restore --list tessera.dump > contents.txt
```

The dump is a database snapshot, not an atomic snapshot of Git, OpenCode or
other services. Record the backup interval. A successful archive listing
does not validate the data; restore and inspect a copy.

## Restore under a hold

Use a separate, trusted PostgreSQL instance inaccessible to application
clients. Check the source and archive checksums first. Provision a private
recovery owner and restrict connections before restoring. Use a new database
for each attempt. Never restore over the live volume.

```sh
set -eu
export PGSERVICE=tessera_isolated
createdb -T template0 tessera_review
pg_restore --exit-on-error --single-transaction --no-owner --no-acl \
  -d tessera_review tessera.dump
psql -X -v ON_ERROR_STOP=1 -d tessera_review \
  -c 'CREATE TABLE IF NOT EXISTS public.tessera_restore_hold ()'
```

The last command is the SQL equivalent of [holdRestore](restore-hold.ts).
Commit it separately before connecting any inspector. Stop on any error.
Verify the marker on a new connection. Ownership and SQL grants are not
portable: review them separately; restored application grants do not prove
current authority.

The marker blocks ordinary guided starts, reads and advancement with
`Uncertain`, including re-entry at a saved send step. It cannot detect an
unmarked rollback, stop a running worker, protect arbitrary SQL or fence
other dispatchers. Keep workers, DBOS startup, clients and delivery offline.
Do not drop the marker or promote this copy. Discard a failed rehearsal
and repeat on a new copy from a verified backup.

## Check compatibility before contacting a service

- Use the [pinned stack](../docs/development.md). This rehearsal covers
  PostgreSQL 18.7 and the [journal migrations](migrations.ts) through
  `016_accepted_effects`. Compare every migration ID and name. On a verified
  prefix from 001–004 through 001–015, apply `migrate` once to the held copy,
  verify the sequence through 016 and repeat to check there is no further work.
  This is a forward-only change: since 005, two operators can reuse a
  request ID. Never edit migration history or roll records back to the old
  uniqueness rule. The [journal test](postgres.test.ts) rehearses restored
  copies at 001–005 and 001–006: the upgrade gives the schema of a new
  database, keeps the rows and leaves the copy held. Today's migrations build
  these prefixes, not a historical release, so a dump of an old release can
  still differ.
- The [inspector](restore.ts) requires the full 001–016 sequence, the guided
  tables, the operation tables that the supplied readers query, DBOS 5.7.0
  schema version 136, `tessera-guided-v1`, application version `v1` and the
  matching `js_superjson` ticket envelope. Missing tables, conflicting inputs,
  unknown versions or decode failures stop inspection. Keep the matching
  worker, step order and codecs for pending invocations. Give incompatible
  workflows a new version and rehearse old records in isolation before
  rollout. No engine conversion, downgrade or automatic replay across
  versions is supported.
- Compare the original project registration with the current trusted host,
  including root, common Git directory, device, inode, service and model.
  Check the lease generation and workspace identity. Verify retained Git
  objects with `git cat-file -e` and compare the base, HEAD, index and file
  bytes against the saved checkpoint. `restore` in the checkpoint module
  extracts files to a fresh directory, not into a live checkout. Files and
  evidence can be inspected elsewhere; moving them does not transfer a
  registration, lease, session or approval. Keep mismatches blocked.

## Repeat the removals of captured texts

A backup from before a [removal](../api/README.md#remove-the-captured-text) brings the
text back, and the restored copy does not know about it. List the removals in the
original store, with a time shortly before the dump began:

```sql
select project_id, run_id, execution_id, removed_by, removal_request,
  removal_reason, removed_at
from tessera_run_sources
where removed_at >= timestamptz '<time before the dump>'
order by removed_at, project_id, run_id, execution_id;
```

Run this query after each removal too, and keep the rows in the private inventory. If the
original store is lost, take the list from there. If neither exists, any restored text may
be one that was removed. Keep the copy closed until its owner decides.

Repeat the removals before anybody reads a captured issue in the copy:

1. Commit the [hold](#restore-under-a-hold) and keep every client offline.
2. Apply `migrate` to the held copy. A copy from before 015 has no columns for a removal.
3. Go through the list from the oldest removal to the newest. For each row call
   [removeRunSource](postgres-source-removal.ts) from trusted code with the same actor,
   request ID and reason. The function does not check the hold or a grant, so verify first
   that the connection leads to the copy. A removal that the copy already holds returns its
   receipt and changes only the audit. Each audit row names the original actor and not the
   operator, so note in the private inventory who repeated the removals.
4. If a call fails with the reason `Absent`, look for the run in the copy. A run that is
   newer than the backup has no text there. Investigate every other failure.
5. Run the query on the copy and compare the rows. Apart from the runs of step 4, which are
   missing, only `removed_at` may differ, because it holds the time of the repeat.

The archive itself still holds the text. Delete it as soon as a newer verified backup
replaces it.

## Reconcile each invocation

The recovery host must authorize the operator, project and run using current
policy before lookup. Supply the independently saved `RecoveryPoint` to
`inspectRestore` outside a transaction. It checks the workflow input,
replays the journal, verifies the frozen launch and reads the step history.
The host supplies a read-only probe; the [rehearsal](restore.test.ts) shows
the binding to the [OpenCode adapter](../runtime/opencode.ts).

- Supply one operation reader for every installed adapter, keyed by adapter ID.
  The run belongs to the adapter in its saved executor binding, or to OpenCode
  if it was saved before bindings existed. Inspection fails if that adapter's
  reader is missing or any supplied store cannot be read. Operations found in
  other stores always appear in `unmatchedOperations`. If the owner's store
  holds the same operation, its session stays `unknown` and is not observed.
- Supply the reader of the enrolled work, so that `work` names the native work
  that may still write. Its reports are older than the copy: they are what the
  host last said and prove no present state. `unmatchedOperations` also lists
  each operation that only this work names. The report never permits a dispatch,
  even if every unit is accounted for.
- If enrolled work stays uncertain after a restart, keep its lease and start no
  replacement. Find the work at its host under the identities in `work`. Run
  the OpenCode service at its original address, because saved operations are
  bound to it. OpenCode forgets its commands when it restarts. If neither
  Tessera nor the session holds the end of a command, the stage stays blocked,
  even if you know that the process is gone. An Orca worker has ended only when
  Orca reports `exited`; its owner can close the terminal in Orca. The reasons
  and next steps are in
  [native background work](../runtime/README.md#resolve-an-unknown-stage).
- Compare every external operation with the independent inventory, including
  operations newer than the dump. Investigate `unmatchedOperations`, unknown
  outcomes, missing records and delivery gaps with their owners. No recorded
  submission means **unknown**, even if the matching session is `located`.
  For submitted prompts reconcile the bound session against service state
  and history. `completed` describes the remote prompt, not task acceptance.
  Never create a replacement session, submit, cancel or redeliver to probe.
- Verify artifact owners, digests and access against the inventory. Missing
  pins, lost reports or unverifiable content leave evidence `unavailable`.
  Recover exact bytes from a trusted retained set or keep dependent work
  blocked. `available` covers recorded references only.
- In a separate verified state directory, run [repairStatus](postgres-status.ts)
  and compare journal sequence and outbox links. A `current` projection
  can still describe stale work or a lost report. It grants no dispatch.
  Do not rewind a consumer or acknowledge delivery from this projection.

Retain the discrepancies and observations privately. Inspection always
returns `dispatch: false` or fails. If the original store is lost, escalate
unresolved effects to the responsible operator. There is no automatic
cutover, safe retry inference, or recovery of an unrecorded external effect.

## Rehearse

With Docker, the pinned dependencies and installed OpenCode, run
`TESSERA_TEST_POSTGRES=1 bun run test state/restore.test.ts` from the
repository root. The suite uses disposable databases, a real DBOS worker
and a local model endpoint. It exercises a 004 upgrade, an empty operation
ledger, snapshots around submission, incompatible versions, lost evidence
and status repair. It does not certify external backup media or failover.

Run `TESSERA_TEST_POSTGRES=1 bun run test state/postgres.test.ts` for the
upgrades of restored copies at 001–005 and 001–006.
