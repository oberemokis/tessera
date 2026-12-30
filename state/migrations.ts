import { Effect } from "effect";
import { Migrator, SqlClient } from "effect/sql";

/** Create tables for runs, executions, journal events, command receipts, and the outbox. */
function* createJournalTables() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table tessera_runs(
    project_id text, run_id text, version integer not null check(version>=0),
    primary key(project_id,run_id))`;

  yield* sql`create table tessera_executions(
    project_id text, run_id text, execution_id text, status text not null,
    primary key(project_id,run_id,execution_id),
    foreign key(project_id,run_id) references tessera_runs)`;

  yield* sql`create table tessera_journal(
    project_id text, run_id text, execution_id text not null,
    sequence integer check(sequence>0), event_id text unique not null,
    event jsonb not null, recorded_at timestamptz not null default now(),
    primary key(project_id,run_id,sequence),
    foreign key(project_id,run_id,execution_id) references tessera_executions)`;

  yield* sql`create table tessera_receipts(
    project_id text, actor_id text, request_id text, command text not null,
    digest text not null, receipt jsonb not null, event_id text unique not null references tessera_journal(event_id),
    primary key(project_id,actor_id,request_id))`;

  yield* sql`create table tessera_outbox(
    event_id text primary key references tessera_journal(event_id), delivered_at timestamptz)`;
}

const journal = Effect.gen(createJournalTables);

/** Index only undelivered outbox entries by event ID. */
function* indexPendingDeliveries() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create index tessera_pending on tessera_outbox(event_id) where delivered_at is null`;
}

const pending = Effect.gen(indexPendingDeliveries);

/** Create approval, intent, and audit tables; index audit entries by project and request. */
function* createApprovalTables() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table tessera_approvals(
 project_id text, approval_id text, request_id text not null,
 scope jsonb not null, status text not null check(status in ('pending','consumed','cancelled','rejected','revoked')),
 primary key(project_id,approval_id),unique(project_id,request_id))`;

  yield* sql`create table tessera_intents(
 project_id text,approval_id text,operation_id text unique not null,
 primary key(project_id,approval_id),
 foreign key(project_id,approval_id) references tessera_approvals)`;

  yield* sql`create table tessera_audit(
 id bigint generated always as identity primary key,
 recorded_at timestamptz not null default clock_timestamp(),
 project_id text not null,request_id text not null,approval_id text,
 actor_id text not null,action text not null,target text not null,policy text not null,
 event text not null,result text not null,reason text not null,operation_id text)`;

  yield* sql`create index tessera_audit_request on tessera_audit(project_id,request_id,id)`;
}

const approvals = Effect.gen(createApprovalTables);

/** Create tables for owner-scoped artifacts, readers, and journal links; enforce SHA-256 integrity. */
function* createArtifactTables() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table tessera_artifacts(
 project_id text, owner_id text, digest text, content bytea not null,
 retain_until timestamptz not null,
 primary key(project_id,owner_id,digest),
 constraint artifact_integrity check(digest=encode(sha256(content),'hex')))`;

  yield* sql`create table tessera_readers(
 project_id text,owner_id text,digest text,actor_id text,
 primary key(project_id,owner_id,digest,actor_id),
 foreign key(project_id,owner_id,digest) references tessera_artifacts on delete cascade)`;

  yield* sql`create table tessera_evidence(
 project_id text,run_id text,sequence integer,owner_id text,digest text,
 primary key(project_id,run_id,sequence,owner_id,digest),
 foreign key(project_id,run_id,sequence) references tessera_journal,
 foreign key(project_id,owner_id,digest) references tessera_artifacts)`;

  yield* sql`create index tessera_pins on tessera_evidence(project_id,owner_id,digest)`;
}

const artifacts = Effect.gen(createArtifactTables);

/** Scope approval request IDs by project and actor; create the client command table. */
function* migrateClientCommands() {
  const sql = yield* SqlClient.SqlClient;

  // Existing approval scopes already identify the operator who opened the gate.
  yield* sql`create unique index tessera_approval_request
    on tessera_approvals(project_id,(scope->>'actorId'),request_id)`;

  yield* sql`alter table tessera_approvals
    drop constraint tessera_approvals_project_id_request_id_key`;

  // A pause or resume advances the guided cursor without emitting a journal event.
  yield* sql`create table tessera_client_commands(
    project_id text, actor_id text, request_id text, digest text not null,
    run_id text not null, execution_id text not null,
    command jsonb not null, ticket jsonb not null, denied boolean not null,
    primary key(project_id,actor_id,request_id),
    foreign key(project_id,run_id,execution_id) references tessera_executions)`;
}

const clientCommands = Effect.gen(migrateClientCommands);

/** Create the table that keeps one record of origin for each imported output. */
function* createImportTable() {
  const sql = yield* SqlClient.SqlClient;

  // No foreign key to tessera_artifacts: collectArtifacts deletes bytes, and the record of an old
  // import must not stop that. The record stays and becomes expired.
  yield* sql`create table tessera_imports(
    project_id text, owner_id text, operation_id text,
    run_id text not null, execution_id text not null,
    digest text not null, record jsonb not null,
    expired boolean not null default false,
    primary key(project_id,owner_id,operation_id),
    foreign key(project_id,run_id,execution_id) references tessera_executions)`;
}

const imports = Effect.gen(createImportTable);

/** Create the table that keeps each remote write and its outcome, without the content sent. */
function* createHostOperationTable() {
  const sql = yield* SqlClient.SqlClient;

  // One approval covers one write, so a second request key cannot reuse it. An outcome needs an
  // earlier request, and only an attributed effect has a receipt.
  yield* sql`create table tessera_host_operations(
    project_id text, actor_id text, request_id text,
    approval_id text not null, operation_id text not null,
    intent jsonb not null, input_digest text not null,
    state text not null check(state in ('recorded','dispatched','absent','observed')),
    fence integer not null default 0 check(fence>=0),
    first_dispatched_at timestamptz, receipt jsonb,
    primary key(project_id,actor_id,request_id),
    unique(project_id,approval_id),
    foreign key(project_id,approval_id) references tessera_intents,
    check(state='recorded' or first_dispatched_at is not null),
    check((state='observed')=(receipt is not null)))`;
}

const hostOperations = Effect.gen(createHostOperationTable);

/**
 * Create the table of captured issues, index the client commands by their execution and let an
 * approval record the content version that it accepted.
 */
function* createRunSourceTable() {
  const sql = yield* SqlClient.SqlClient;

  // The source is kept as bytes, because jsonb refuses a NUL character that an issue can contain.
  yield* sql`create table tessera_run_sources(
    project_id text, run_id text, execution_id text,
    actor_id text not null, request_id text not null, profile text not null,
    installation text not null, repository_id text not null, issue_id text not null,
    issue_number bigint not null check(issue_number>0),
    content_version text not null, source bytea not null, source_digest text not null,
    created_at timestamptz not null default clock_timestamp(),
    primary key(project_id,run_id,execution_id),
    foreign key(project_id,run_id,execution_id) references tessera_executions)`;

  yield* sql`create index tessera_run_sources_issue
    on tessera_run_sources(project_id,installation,repository_id,issue_number)`;

  // A run without a source is asked for its start, which the key of this table does not find.
  yield* sql`create index tessera_client_commands_execution
    on tessera_client_commands(project_id,run_id,execution_id)`;

  // An approval names the content that it accepted, so that a source replaced later is noticed.
  // Every other command and every earlier one has no version.
  yield* sql`alter table tessera_client_commands add column content_version text`;
}

const runSources = Effect.gen(createRunSourceTable);

/** Create the table that keeps what each call learned about a review, without its text. */
function* createReviewRequestTable() {
  const sql = yield* SqlClient.SqlClient;

  // No foreign key, because a refused command has no operation. A repeated command adds a row.
  yield* sql`create table tessera_review_requests(
    id bigint generated always as identity primary key,
    project_id text not null, actor_id text not null, request_id text not null,
    run_id text not null, receipt jsonb not null,
    created_at timestamptz not null default clock_timestamp())`;

  yield* sql`create index tessera_review_requests_run
    on tessera_review_requests(project_id,run_id,id)`;
}

const reviewRequests = Effect.gen(createReviewRequestTable);

/** Create the table that keeps what each call learned about a comment, without its text. */
function* createFeedbackReceiptTable() {
  const sql = yield* SqlClient.SqlClient;

  // No foreign key, because a refused command has no operation. A repeated command adds a row.
  yield* sql`create table tessera_feedback_receipts(
    id bigint generated always as identity primary key,
    project_id text not null, actor_id text not null, request_id text not null,
    run_id text not null, receipt jsonb not null,
    created_at timestamptz not null default clock_timestamp())`;

  yield* sql`create index tessera_feedback_receipts_run
    on tessera_feedback_receipts(project_id,run_id,id)`;
}

const feedbackReceipts = Effect.gen(createFeedbackReceiptTable);

/** Create the table of received events with the indexes that keep one accepted row per content. */
function* createInboxTable() {
  const sql = yield* SqlClient.SqlClient;

  // No foreign key to tessera_runs, because a subscription can exist before the first run. The
  // adapters own the list of actions, so the check only keeps free text of a host out.
  yield* sql`create table tessera_webhook_inbox(
    id bigint generated always as identity primary key,
    subscription_id text not null, project_id text not null,
    delivery_id text not null, content_digest text not null,
    kind text not null check(kind in ('issue','change','push','ci')),
    object text, revision text, action text check(action ~ '^[a-z_]+$'),
    state text not null check(state in ('accepted','quarantined','handled','expired')),
    received_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null,
    unique(subscription_id,delivery_id,content_digest))`;

  yield* sql`create unique index tessera_webhook_inbox_accepted_content
    on tessera_webhook_inbox(subscription_id,content_digest) where state='accepted'`;

  yield* sql`create unique index tessera_webhook_inbox_accepted_delivery
    on tessera_webhook_inbox(subscription_id,delivery_id) where state='accepted'`;

  // Ended rows stay and still recognize a repeat, so every delivery searches all of them.
  yield* sql`create index tessera_webhook_inbox_content
    on tessera_webhook_inbox(subscription_id,content_digest)`;

  yield* sql`create index tessera_webhook_inbox_open
    on tessera_webhook_inbox(subscription_id,id) where state in ('accepted','quarantined')`;
}

/** Create the tables that count refusals, name possible losses and keep the last served times. */
function* createReceiverTables() {
  const sql = yield* SqlClient.SqlClient;

  // One row for each hour bounds what a stranger can write.
  yield* sql`create table tessera_webhook_refusals(
    subscription_id text,
    reason text check(reason in ('unauthenticated','stale','oversized','malformed',
      'repository','kind','backlog','conflict')),
    hour timestamptz, count integer not null check(count>0),
    primary key(subscription_id,reason,hour))`;

  yield* sql`create table tessera_webhook_gaps(
    id bigint generated always as identity primary key,
    subscription_id text not null, project_id text not null,
    reason text not null check(reason in ('offline','backlog','expired')),
    since timestamptz not null, until timestamptz,
    closed_by text, closed_at timestamptz,
    check(until>=since),
    check((closed_by is null)=(closed_at is null)))`;

  yield* sql`create unique index tessera_webhook_gaps_open
    on tessera_webhook_gaps(subscription_id,reason) where closed_at is null`;

  yield* sql`create table tessera_webhook_receivers(
    subscription_id text primary key, served_at timestamptz not null)`;
}

/** Create everything that the webhook receiver stores. */
function* createWebhookTables() {
  yield* createInboxTable();

  yield* createReceiverTables();
}

const webhookInbox = Effect.gen(createWebhookTables);

/** Create the table that keeps each native request of a run and the one reply that was claimed. */
function* createDecisionTable() {
  const sql = yield* SqlClient.SqlClient;

  // The shown text and the reply are untrusted. No other column holds a text of a model.
  yield* sql`create table tessera_decisions(
    project_id text, decision_id text,
    run_id text not null, execution_id text not null, grant_id text not null,
    source text not null check(source in ('opencode','orca')),
    instance text not null, session text not null, request text not null,
    shown jsonb not null, shown_digest text not null, plan_digest text not null,
    deadline timestamptz not null,
    state text not null default 'pending' check(state in ('pending','intended','applied',
      'superseded','cancelled','lost','expired','uncertain')),
    actor_id text, request_id text, reply jsonb, retry uuid, claimed_at timestamptz,
    created_at timestamptz not null default clock_timestamp(), settled_at timestamptz,
    primary key(project_id,decision_id),
    unique(project_id,run_id,source,instance,session,request),
    foreign key(project_id,run_id,execution_id) references tessera_executions,
    check(num_nulls(actor_id,request_id,reply,retry,claimed_at) in (0,5)),
    check((settled_at is null)=(state in ('pending','intended','uncertain'))))`;

  // One request ID of an actor answers one decision, whichever run the decision belongs to.
  yield* sql`create unique index tessera_decisions_reply
    on tessera_decisions(project_id,actor_id,request_id) where request_id is not null`;
}

const pendingDecisions = Effect.gen(createDecisionTable);

/** Create the table that keeps one claimed start for each rule and object. */
function* createTriggerClaimTable() {
  const sql = yield* SqlClient.SqlClient;

  // No foreign key to tessera_runs, because a claim is committed before its run exists.
  yield* sql`create table tessera_trigger_claims(
    project_id text, rule_id text, api_root text, repository_id text, object text,
    actor_id text not null, rule_digest text not null, command jsonb not null,
    state text not null check(state in ('pending','started','cancelled')),
    run_id text not null, execution_id text not null,
    attempts integer not null check(attempts>0),
    created_at timestamptz not null default clock_timestamp(), settled_at timestamptz,
    primary key(project_id,rule_id,api_root,repository_id,object),
    check((settled_at is null)=(state='pending')))`;
}

/** Create the numbers of the reads and the table that keeps the newest evidence of each run. */
function* createTriggerEvidenceTable() {
  const sql = yield* SqlClient.SqlClient;

  // A number is taken before the host is read, so it orders the reads and not their writes.
  yield* sql`create sequence tessera_trigger_reads as bigint`;

  yield* sql`create table tessera_trigger_evidence(
    project_id text, rule_id text, api_root text, repository_id text, object text, run_id text,
    head text not null, digest text not null, facts jsonb not null,
    sequence bigint not null check(sequence>0),
    observed_at timestamptz not null default clock_timestamp(),
    read_at timestamptz not null default clock_timestamp(),
    primary key(project_id,rule_id,api_root,repository_id,object,run_id))`;

  yield* sql`create index tessera_trigger_evidence_run
    on tessera_trigger_evidence(project_id,run_id)`;
}

/** Create the table that keeps what was decided about each object, without a text of the host. */
function* createTriggerDecisionTable() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table tessera_trigger_decisions(
    id bigint generated always as identity primary key,
    project_id text not null, rule_id text,
    api_root text not null, repository_id text not null, object text,
    outcome text not null check(outcome in ('start','refresh','ignore','defer')),
    reason text check(reason in ('no-rule','disabled','unproven-reader','repository','own',
      'actor','closed','untrusted-fork','workflow','unlinked','rule-changed',
      'unreadable','denied','limit','claimed','attempts')),
    run_id text, recorded_at timestamptz not null default clock_timestamp())`;

  yield* sql`create index tessera_trigger_decisions_project
    on tessera_trigger_decisions(project_id,id)`;

  // The newest decision about a change takes part in the order in which changes are read again.
  yield* sql`create index tessera_trigger_decisions_object
    on tessera_trigger_decisions(project_id,api_root,repository_id,object,recorded_at)`;
}

/** Create everything that the triggers store. */
function* createTriggerTables() {
  yield* createTriggerClaimTable();

  yield* createTriggerEvidenceTable();

  yield* createTriggerDecisionTable();
}

const triggers = Effect.gen(createTriggerTables);

/** Create the table that keeps who works on each browser check, its page and its one result. */
function* createBrowserCheckTable() {
  const sql = yield* SqlClient.SqlClient;

  // A stored JSON null would look like a missing value to a reader, so each document is an object.
  yield* sql`create table tessera_browser_checks(
    project_id text, operation_id text,
    run_id text not null, execution_id text not null,
    check_digest text not null, candidate jsonb not null check(jsonb_typeof(candidate)='object'),
    owner uuid not null, lease_until timestamptz not null,
    address text, target jsonb check(jsonb_typeof(target)='object'),
    result jsonb check(jsonb_typeof(result)='object'),
    created_at timestamptz not null default clock_timestamp(), settled_at timestamptz,
    primary key(project_id,operation_id),
    foreign key(project_id,run_id,execution_id) references tessera_executions,
    check((result is null)=(settled_at is null)))`;
}

const browserChecks = Effect.gen(createBrowserCheckTable);

/** Let an approval record the digest of the record that it accepted, and fill in earlier ones. */
function* bindApprovedRecords() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_client_commands add column source_digest text`;

  // An earlier approval named only a version, so the present record of that version stands for the
  // accepted one. Any other approval with a version keeps no digest, and its source is refused.
  yield* sql`update tessera_client_commands approval set source_digest=captured.source_digest
    from tessera_run_sources captured
    where approval.project_id=captured.project_id and approval.run_id=captured.run_id
    and approval.execution_id=captured.execution_id
    and approval.command->>'action'='approve' and not approval.denied
    and approval.content_version=captured.content_version`;
}

/** Let the captured text of a run be removed while its row says who removed it, when and why. */
function* allowSourceRemoval() {
  const sql = yield* SqlClient.SqlClient;

  // The first check keeps a lost text from passing as a removed one.
  yield* sql`alter table tessera_run_sources
    alter column source drop not null,
    add column removed_at timestamptz, add column removed_by text,
    add column removal_request text, add column removal_reason text,
    add check((source is null)=(removed_at is not null)),
    add check(num_nulls(removed_at,removed_by,removal_request,removal_reason) in (0,4))`;
}

/** Bind approvals to exact records, and make room for the removal of a captured text. */
function* bindSources() {
  yield* bindApprovedRecords();

  yield* allowSourceRemoval();
}

const sourceBindings = Effect.gen(bindSources);

/** Let an operation keep the effect that the host accepted, before its outcome is settled. */
function* keepAcceptedEffects() {
  const sql = yield* SqlClient.SqlClient;

  // Null means that no accepted answer is proven. Rows from before this migration have it too.
  yield* sql`alter table tessera_host_operations add column accepted_effect_id text`;
}

const acceptedEffects = Effect.gen(keepAcceptedEffects);

const run = Migrator.make({});

const table = "tessera_migrations";

const first = {
  "001_journal": journal,
};

/** Bootstrap the original schema for upgrade verification. */
export const initialMigration = run({
  table,
  loader: Migrator.fromRecord(first),
});

const previous = {
  ...first,
  "002_pending": pending,
  "003_approvals": approvals,
  "004_artifacts": artifacts,
};

/** Restore the last schema with project-wide approval request keys for upgrade tests. */
export const beforeClientCommands = run({
  table,
  loader: Migrator.fromRecord(previous),
});

const withClientCommands = {
  ...previous,
  "005_client_commands": clientCommands,
};

/** Restore the last schema without records of imported outputs for upgrade tests. */
export const beforeImports = run({
  table,
  loader: Migrator.fromRecord(withClientCommands),
});

const withImports = {
  ...withClientCommands,
  "006_imports": imports,
};

/** Restore the last schema without host operations for upgrade tests. */
export const beforeHostOperations = run({
  table,
  loader: Migrator.fromRecord(withImports),
});

const withHostOperations = {
  ...withImports,
  "007_host_operations": hostOperations,
};

/** Restore the last schema without the sources of runs for upgrade tests. */
export const beforeRunSources = run({
  table,
  loader: Migrator.fromRecord(withHostOperations),
});

const withRunSources = {
  ...withHostOperations,
  "008_run_sources": runSources,
};

/** Restore the last schema without receipts of review requests for upgrade tests. */
export const beforeReviewRequests = run({
  table,
  loader: Migrator.fromRecord(withRunSources),
});

const withReviewRequests = {
  ...withRunSources,
  "009_review_requests": reviewRequests,
};

/** Restore the last schema without receipts of comments for upgrade tests. */
export const beforeFeedbackReceipts = run({
  table,
  loader: Migrator.fromRecord(withReviewRequests),
});

const withFeedbackReceipts = {
  ...withReviewRequests,
  "010_feedback_receipts": feedbackReceipts,
};

/** Restore the last schema without the webhook inbox for upgrade tests. */
export const beforeWebhookInbox = run({
  table,
  loader: Migrator.fromRecord(withFeedbackReceipts),
});

const withWebhookInbox = {
  ...withFeedbackReceipts,
  "011_webhook_inbox": webhookInbox,
};

/** Restore the last schema without pending decisions for upgrade tests. */
export const beforeDecisions = run({
  table,
  loader: Migrator.fromRecord(withWebhookInbox),
});

const withPendingDecisions = {
  ...withWebhookInbox,
  "012_pending_decisions": pendingDecisions,
};

/** Restore the last schema without the store of the triggers for upgrade tests. */
export const beforeTriggers = run({
  table,
  loader: Migrator.fromRecord(withPendingDecisions),
});

const withTriggers = {
  ...withPendingDecisions,
  "013_triggers": triggers,
};

/** Restore the last schema without browser checks for upgrade tests. */
export const beforeBrowserChecks = run({
  table,
  loader: Migrator.fromRecord(withTriggers),
});

const withBrowserChecks = {
  ...withTriggers,
  "014_browser_checks": browserChecks,
};

/** Restore the last schema without digests of approved sources for upgrade tests. */
export const beforeSourceBindings = run({
  table,
  loader: Migrator.fromRecord(withBrowserChecks),
});

const withSourceBindings = {
  ...withBrowserChecks,
  "015_source_bindings": sourceBindings,
};

/** Restore the last schema without the effects of accepted answers for upgrade tests. */
export const beforeAcceptedEffects = run({
  table,
  loader: Migrator.fromRecord(withSourceBindings),
});

/** Apply outstanding journal migrations before accepting commands. */
export const migrate = run({
  table,
  loader: Migrator.fromRecord({
    ...withSourceBindings,
    "016_accepted_effects": acceptedEffects,
  }),
});
