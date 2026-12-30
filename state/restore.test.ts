import { Data, Effect, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import type { SavedOperation } from "../core/binding.ts";
import { LaunchInput, type Remote, type Run, type Ticket } from "../core/guided.ts";
import { jsonDigest } from "../digest.ts";
import {
  approverClient,
  operatorClient,
  completedSession,
  launch,
  repository,
} from "../guided-fixture.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "../guided.ts";
import { targetFor } from "../orchestration/guided.ts";
import type { Layer } from "../orchestration/settings.ts";
import { createRegistry, type ExecutionKey, type OperationStore } from "../runtime/adapters.ts";
import { claudeInstallation } from "../runtime/claude-fixture.ts";
import { claudeStore } from "../runtime/claude-store.ts";
import { claudeExecutor } from "../runtime/claude.ts";
import { controlledRuntime } from "../runtime/controlled-fixture.ts";
import { openCode, type Options } from "../runtime/opencode.ts";
import { migrateOperations, openCodeStore } from "../runtime/operations.ts";
import { Reconciliation, RuntimeFailure, Sessions, Target } from "../runtime/runtime.ts";
import { expectServiceCount } from "../runtime/service-assertions.ts";
import { fixture } from "../runtime/service-fixture.ts";
import { type NewWork, type SavedWork, workStore } from "../runtime/work-store.ts";
import type { WorkObservation } from "../runtime/work.ts";
import { guidedWorkerExit } from "../workflow-fixture.ts";

import { provision } from "../workspace/roots.ts";
import { beforeClientCommands, migrate } from "./migrations.ts";
import { savedIssue } from "../memory/repository-issue-fixture.ts";
import { readArtifact, storeArtifact } from "./postgres-artifacts.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { beginGuided, migrateGuided } from "./postgres-guided.ts";
import { loadRunSource } from "./postgres-issues.ts";
import { removeRunSource } from "./postgres-source-removal.ts";
import { insertSourcedExecution } from "./run-source-fixture.ts";
import { readStatus, repairStatus } from "./postgres-status.ts";
import { holdRestore, requireDatabase } from "./restore-hold.ts";
import { inspectRestore, type RecoveryPoint } from "./restore.ts";

/** Supply an asynchronous archive restore function that takes no arguments and returns nothing. */
type Archive = () => Promise<void>;

const owner = {
  projectId: "PROJECT-a",
  actorId: "ACTOR-owner",
};

/** Count all operations in the OpenCode ledger. */
const operationCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select operation_id from tessera_opencode`;

  return rows.length;
});

/** Delete evidence at sequence four and all report artifacts referenced by guided steps. */
const loseReport = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_evidence where sequence=4`;

  yield* sql`delete from tessera_artifacts where digest in (select report from tessera_guided_steps)`;
});

/** List recorded review report digests in ascending step cursor order. */
const reviewReports = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Receive the digest of a guided step's review report. */
    report: string;
  }>`
    select report from tessera_guided_steps where report is not null order by cursor`;
});

/** Remove a review report's step references, evidence, and artifact by digest. */
const eraseReview = Effect.fn(function* (digest: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_guided_steps set report=null where report=${digest}`;

  yield* sql`delete from tessera_evidence where digest=${digest}`;

  yield* sql`delete from tessera_artifacts where digest=${digest}`;
});

/** Detach every operation from its session and return all operation identifiers. */
const loseAttachment = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Receive the operation identifier for each cleared session link. */
    operation_id: string;
  }>`update tessera_opencode set session_id=null returning operation_id`;
});

/** Delete the input evidence entry at sequence two. */
const loseInputPin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_evidence where sequence=2`;
});

/** Set every workflow's application version to a mismatched value. */
const changeVersion = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update dbos.workflow_status set application_version='other'`;
});

/** Set every DBOS migration record to version 137. */
const changeEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update dbos.dbos_migrations set version=137`;
});

/** Change the recorded name of application migration three. */
const changeSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_migrations set name='other' where migration_id=3`;
});

/** Leave a copy whose history ends before the migration for imported outputs. */
function* loseImportsMigration() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_migrations where migration_id>=6`;
}

/** Leave a copy whose history ends before the migration for host operations. */
function* loseHostOperationsMigration() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_migrations where migration_id>=7`;
}

/** Create a service-specific observer for locating sessions and reconciling submitted prompts. */
function observer(service: Options) {
  return (
    /** Inspect the remote session using the service options and leased workspace. */
    function observeWorkspaceSession(run: Run, work: Remote, submitted: boolean) {
      const layer = openCode({
        ...service,
        directory: work.lease.path,
        workspace: work.lease.identity,
      });

      return Effect.gen(
        /** Locate unsubmitted sessions or reconcile submissions, treating mismatches and absences as unknown. */
        function* resolveRemoteSessionState() {
          const target = yield* targetFor(run, work);

          const session = work.session;

          if (!submitted) {
            const sessions = yield* Sessions;

            return (yield* sessions.locate(target)) === session
              ? ("located" as const)
              : ("unknown" as const);
          }

          const resolver = yield* Reconciliation;

          const { state } = yield* resolver.reconcile({
            target,
            session,
          });

          return state === "absent" ? "unknown" : state;
        },
      ).pipe(Effect.provide(layer));
    }
  );
}

/** Pair an adapter ID with the reader of its operation store. */
type Reader = readonly [string, OperationStore["read"]];

const openCodeReader: Reader = [openCodeStore.adapter, openCodeStore.read];

/** Collect readers in the order inspection receives them. */
function readersOf(...entries: readonly Reader[]) {
  return new Map(entries);
}

/** Stand in for another adapter's store that holds exactly these records. */
function storeHolding(...saved: readonly SavedOperation[]): OperationStore["read"] {
  /** Answer the same records for every execution. */
  function readSaved() {
    return Effect.succeed(saved);
  }

  return readSaved;
}

/** A store that cannot say what it holds. */
function unreadableStore() {
  return Effect.fail(
    new RuntimeFailure({
      reason: "UnknownOutcome",
    }),
  );
}

/** Answer every probe with a located session and count the probes. */
function countingObserver() {
  let probes = 0;

  /** Count the probe without contacting a service. */
  function locate() {
    probes += 1;

    return Effect.succeed("located" as const);
  }

  /** Report how many sessions inspection observed. */
  function count() {
    return probes;
  }

  return {
    locate,
    count,
  };
}

/** Describe the only session of a restored run and the operations left unmatched. */
function recovered(
  session: string,
  submitted: boolean | null,
  state: "located" | "unknown",
  ...unmatchedOperations: string[]
) {
  return {
    sessions: [
      {
        session,
        submitted,
        state,
      },
    ],
    unmatchedOperations,
  };
}

/** Reproduce the registration digest that predates adapter bindings. */
function legacyRegistration(
  { root, common, device, inode }: GuidedHost["project"],
  { baseUrl, model }: Options,
) {
  return jsonDigest([
    root,
    common,
    String(device),
    String(inode),
    baseUrl,
    model.providerID,
    model.id,
  ]);
}

/** Name the controlled executor as the runtime default. */
const controlledDefault: Layer = {
  kind: "run",
  file: "default.jsonc",
  config: {
    version: 1,
    runtime: {
      adapter: "controlled",
    },
  },
};

/** Repeat the proposal as another run that selects the controlled executor. */
function controlledProposal(proposal: ReturnType<typeof launch>) {
  return {
    ...proposal,
    command: {
      ...proposal.command,
      runId: "RUN-bound",
      requestId: "REQUEST-bound",
      executionId: "EXEC-bound",
      taskId: "TASK-bound",
    },
    snapshot: launch(proposal.base, 2, controlledDefault).snapshot,
  };
}

/** Delete every reservation from the OpenCode ledger. */
const loseOperation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_opencode`;
});

/** Read the identifier of the only reservation in the OpenCode ledger. */
const reservedOperation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Receive the reserved operation identifier. */
    operation_id: string;
  }>`select operation_id from tessera_opencode`;

  if (!row) {
    return yield* Effect.die(Error("Missing operation"));
  }

  return row.operation_id;
});

/** Point the recorded recovery workflow at another run, as that run's own worker would have. */
const retargetWorkflow = Effect.fn(function* (ticket: Ticket) {
  const sql = yield* SqlClient.SqlClient;

  const inputs = JSON.stringify({
    json: [ticket],
    __dbos_serializer: "superjson",
  });

  yield* sql`update dbos.workflow_input set inputs=${inputs} where workflow_uuid='guided-restart'`;

  yield* sql`update dbos.workflow_status set inputs=null where workflow_uuid='guided-restart'`;
});

/** Supply a restore point and the session its run attached. */
type Saved = {
  /** Identify the restored run. */
  readonly point: RecoveryPoint;

  /** Supply the session saved by the run's cursor. */
  readonly session: string;
};

/** Add the reservation that the legacy run made in the OpenCode ledger. */
type LegacySaved = Saved & {
  /** Identify the reserved operation. */
  readonly operationId: string;
};

/** Describe the records one inspection reads and what they allow it to conclude. */
type Association = {
  /** Name the row in a failed comparison. */
  readonly records: string;

  /** Identify the restored run. */
  readonly point: RecoveryPoint;

  /** Change the restored copy before inspection. */
  readonly damage: Effect.Effect<unknown, unknown, SqlClient.SqlClient>;

  /** Supply the operation readers in the order inspection receives them. */
  readonly readers: ReadonlyMap<string, OperationStore["read"]>;

  /** Require these sessions and unmatched operations. */
  readonly expected: ReturnType<typeof recovered>;

  /** Count the sessions that may be observed. */
  readonly probes: number;
};

/** Claim an operation for a session that no restored cursor saved. */
function foreignClaim(operationId: string): SavedOperation {
  return {
    operationId,
    session: "SESSION-foreign",
    submitted: true,
  };
}

/** List the records behind each inspection and the most they allow it to conclude. */
function associations(legacy: LegacySaved, bound: Saved): Association[] {
  const own = legacy.operationId;

  const boundRecord = {
    operationId: "OP-bound",
    session: bound.session,
    submitted: false,
  };

  return [
    {
      records: "legacy: the owning store alone",
      point: legacy.point,
      damage: Effect.void,
      readers: readersOf(openCodeReader),
      expected: recovered(legacy.session, false, "located"),
      probes: 1,
    },
    {
      records: "legacy: another store holds another operation",
      point: legacy.point,
      damage: Effect.void,
      readers: readersOf(openCodeReader, ["controlled", storeHolding(foreignClaim("OP-other"))]),
      expected: recovered(legacy.session, false, "located", "OP-other"),
      probes: 1,
    },
    {
      records: "legacy: no record",
      point: legacy.point,
      damage: loseOperation,
      readers: readersOf(openCodeReader),
      expected: recovered(legacy.session, null, "unknown"),
      probes: 0,
    },
    {
      records: "legacy: a record without its session",
      point: legacy.point,
      damage: loseAttachment,
      readers: readersOf(openCodeReader),
      expected: recovered(legacy.session, null, "unknown", own),
      probes: 0,
    },
    {
      records: "legacy: owner entries precede other stores in reader order",
      point: legacy.point,
      damage: loseAttachment,
      readers: readersOf(["second", storeHolding(foreignClaim("OP-second"))], openCodeReader, [
        "third",
        storeHolding(foreignClaim("OP-third")),
      ]),
      expected: recovered(legacy.session, null, "unknown", own, "OP-second", "OP-third"),
      probes: 0,
    },
    {
      records: "legacy: a second store claims the same operation",
      point: legacy.point,
      damage: Effect.void,
      readers: readersOf(openCodeReader, ["controlled", storeHolding(foreignClaim(own))]),
      expected: recovered(legacy.session, null, "unknown", own),
      probes: 0,
    },
    {
      records: "bound: the bound adapter's store holds the session",
      point: bound.point,
      damage: retargetWorkflow(bound.point.ticket),
      readers: readersOf(openCodeReader, ["controlled", storeHolding(boundRecord)]),
      expected: recovered(bound.session, false, "located"),
      probes: 1,
    },
    {
      records: "bound: the OpenCode store claims the same operation",
      point: bound.point,
      damage: retargetWorkflow(bound.point.ticket),
      readers: readersOf(
        ["opencode", storeHolding(foreignClaim("OP-bound"))],
        ["controlled", storeHolding(boundRecord)],
      ),
      expected: recovered(bound.session, null, "unknown", "OP-bound"),
      probes: 0,
    },
  ];
}

/** Say that the reader of the enrolled work failed. */
class WorkUnreadable extends Data.TaggedError("WorkUnreadable") {}

/** Read the native work of an execution for one inspection. */
type WorkReader = (
  key: ExecutionKey,
) => Effect.Effect<readonly SavedWork[], RuntimeFailure | WorkUnreadable, SqlClient.SqlClient>;

/** Read the enrolled work from the real store on the database that inspection runs on. */
function readEnrolledWork(key: ExecutionKey) {
  return Effect.gen(
    /** Bind the store to the client of the running program and read one execution. */
    function* readFromStore() {
      const sql = yield* SqlClient.SqlClient;

      return yield* workStore(sql).read(key);
    },
  );
}

/** Stand in for a work store that cannot say what it holds. */
function failingWorkReader() {
  return Effect.fail(new WorkUnreadable());
}

/** Describe the attempt of the bound run as work is enrolled under one operation. */
function boundTarget({ projectId, runId, executionId }: Ticket, operationId: string) {
  return S.decodeUnknownSync(Target)({
    projectId,
    runId,
    executionId,
    stageId: "STAGE-implement",
    attemptId: "ATTEMPT-a",
    operationId,
    workspace: "left",
    snapshot: "tree",
  });
}

const boundUnits: readonly NewWork[] = [
  {
    key: "turn-1",
    kind: "turn",
    needs: "outcome",
    native: {
      session: "ses_parent",
    },
  },
  {
    key: "msg_2/call_1",
    kind: "child",
    needs: "outcome",
    native: {
      session: "ses_child",
    },
  },
  {
    key: "msg_2/call_2",
    kind: "command",
    needs: "check",
    native: {
      shell: "sh_a",
    },
  },
];

const turnSettled: WorkObservation = {
  key: "turn-1",
  outcome: "succeeded",
  process: "exited",
};

const childRunning: WorkObservation = {
  key: "msg_2/call_1",
  outcome: "pending",
  process: "running",
};

const childEnded: WorkObservation = {
  key: "msg_2/call_1",
  outcome: "succeeded",
  process: "exited",
};

const commandSucceeded: WorkObservation = {
  key: "msg_2/call_2",
  outcome: "succeeded",
  check: "passed",
  process: "exited",
};

/** Enroll the native work of the bound attempt and save the first report about each unit. */
function enrollBoundWork(ticket: Ticket) {
  return Effect.gen(
    /** Enroll in a fixed order, then report the turn, the child and the command. */
    function* enrollAndReport() {
      const sql = yield* SqlClient.SqlClient;

      const store = workStore(sql);

      const target = boundTarget(ticket, "OP-bound");

      for (const unit of boundUnits) {
        yield* store.enroll(target, unit, 8);
      }

      for (const report of [turnSettled, childRunning, commandSucceeded]) {
        yield* store.record(target, report);
      }
    },
  );
}

/** Save the end of the child in the restored copy, so that every unit is settled. */
function endChild(ticket: Ticket) {
  return Effect.gen(
    /** Join the final report with the saved one. */
    function* recordEnd() {
      const sql = yield* SqlClient.SqlClient;

      yield* workStore(sql).record(boundTarget(ticket, "OP-bound"), childEnded);
    },
  );
}

/** Describe one more child of the bound attempt under the supplied key. */
function strayChild(key: string): NewWork {
  return {
    key,
    kind: "child",
    needs: "nothing",
    native: {
      session: "ses_stray",
    },
  };
}

/** Enroll units that name one claimed operation and, twice, one that no store holds. */
function enrollStrayWork(ticket: Ticket) {
  return Effect.gen(
    /** Add the units to the restored copy. */
    function* enrollUnderOtherOperations() {
      const sql = yield* SqlClient.SqlClient;

      const store = workStore(sql);

      yield* store.enroll(boundTarget(ticket, "OP-claimed"), strayChild("msg_3/call_1"), 8);

      yield* store.enroll(boundTarget(ticket, "OP-lost"), strayChild("msg_3/call_2"), 8);

      yield* store.enroll(boundTarget(ticket, "OP-lost"), strayChild("msg_3/call_3"), 8);
    },
  );
}

/** Write out one enrolled unit of the bound attempt. */
function boundUnit(key: string, kind: string, needs: string) {
  return {
    operationId: "OP-bound",
    attemptId: "ATTEMPT-a",
    key,
    kind,
    needs,
  };
}

/** Write out the saved work of the bound run with the report about its child. */
function restoredWork(childReport: WorkObservation) {
  return [
    {
      attemptId: "ATTEMPT-a",
      record: {
        units: [
          boundUnit("turn-1", "turn", "outcome"),
          boundUnit("msg_2/call_1", "child", "outcome"),
          boundUnit("msg_2/call_2", "command", "check"),
        ],
        observations: [turnSettled, childReport, commandSucceeded],
        cancelled: false,
      },
      native: new Map<string, object>([
        [
          "turn-1",
          {
            session: "ses_parent",
          },
        ],
        [
          "msg_2/call_1",
          {
            session: "ses_child",
          },
        ],
        [
          "msg_2/call_2",
          {
            shell: "sh_a",
          },
        ],
      ]),
    },
  ];
}

/** Read every column of the saved work in the order of enrollment. */
const workRows = Effect.gen(
  /** Select the rows without decoding them. */
  function* selectWorkRows() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select * from tessera_work order by position`;
  },
);

/** Give the report about the turn a field that no report declares. */
const damageReport = Effect.gen(
  /** Change one saved row of the restored copy. */
  function* addUnknownField() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`update tessera_work set report=jsonb_set(report,'{unexpected}','true')
      where key='turn-1'`;
  },
);

postgresSuite(
  "guided recovery",
  /** Recovery inspects restored guided runs while keeping dispatch on hold. */
  function recoverGuidedRuns({ database, backup, reconnect, connection }) {
    /** Restore the archive, put dispatch on hold, then reconnect. */
    async function restore(archive: Archive) {
      await archive();

      await database().runPromise(holdRestore);

      await reconnect();
    }

    /** Start a run the way a current host does. */
    function startBound(host: GuidedHost, proposal: unknown) {
      return database().runPromise(startGuided(host, proposal));
    }

    /** Store the proposal as a host without bindings did, before any client approves it. */
    function startLegacy(options: Options) {
      return (
        /** Record the launch without a bindings key and open its approval. */
        function startWithoutBindings(host: GuidedHost, proposal: unknown) {
          const definition = {
            ...S.decodeUnknownSync(LaunchInput)(proposal),
            registration: legacyRegistration(host.project, options),
          };

          return database().runPromise(beginGuided(definition, host.authorize, host.authority));
        }
      );
    }

    /** Approve a guided run and return its host, ticket, proposal, and recovery point. */
    async function approve(options: Options, contents = "approved", start = startBound) {
      const base = repository(options.directory, contents);

      const host = await operatorClient(options);

      const lead = await approverClient(options);

      await database().runPromise(migrate);

      await database().runPromise(migrateOperations);

      await database().runPromise(migrateGuided);

      const bytes = new TextEncoder().encode("review input");

      const ref = await database().runPromise(storeArtifact(owner, bytes, 60));

      const proposal = {
        ...launch(base),
        inputEvidence: ref.digest,
      };

      const first = await start(host, proposal);

      const { ticket, definition } = await database().runPromise(
        actGuided(lead, first.ticket, "approve"),
      );

      const point = {
        ticket,
        registration: definition.registration,
        workflowId: "guided-restart",
      };

      return {
        host,
        ticket,
        proposal,
        point,
      };
    }

    /** Run the guided worker and verify its exit code matches the crash setting. */
    async function runWorker(
      service: Options,
      ticket: Ticket,
      crash:
        /** Request a worker crash after session attachment but before prompt submission. */
        | "before"
        /** Request a worker crash after prompt submission. */
        | "after"
        /** Run the worker without forcing a crash. */
        | "never",
      signal: AbortSignal,
    ) {
      const [code] = await guidedWorkerExit(service, connection, ticket, crash, signal);

      expectWorkerExitCodes(
        code,
        {
          before: 71,
          after: 72,
          never: 0,
        }[crash],
      );
    }

    /** The worker exits with code 71 before submission, 72 afterward, or 0 normally. */
    function expectWorkerExitCodes(observed: unknown, expected: number) {
      expect(observed).toBe(expected);
    }

    /** Crash the worker after its next prompt, then wait until that session has an outcome. */
    async function submitAttempt(
      options: Options,
      host: GuidedHost,
      ticket: Ticket,
      signal: AbortSignal,
    ) {
      await runWorker(options, ticket, "after", signal);

      const submitted = await database().runPromise(readGuided(host, ticket));

      await database().runPromise(completedSession(host, submitted));
    }

    /** Capture backups before and after submission, requiring session attachment and successful completion. */
    async function checkpoints(options: Options, signal: AbortSignal) {
      const { host, ticket, point } = await approve(options);

      await runWorker(options, ticket, "before", signal);

      const attached = await database().runPromise(readGuided(host, ticket));
      if (attached.progress._tag !== "send") {
        throw Error("Expected attached session");
      }

      const before = backup();

      await runWorker(options, ticket, "after", signal);

      const submitted = await database().runPromise(readGuided(host, ticket));

      expectSubmissionPreservesSession(submitted.progress, {
        ...attached.progress,
        _tag: "observe",
      });

      await database().runPromise(completedSession(host, submitted));

      const after = backup();

      await runWorker(options, ticket, "never", signal);

      const done = await database().runPromise(readGuided(host, ticket));
      if (done.progress._tag !== "succeeded") {
        throw Error("Missing evidence");
      }

      return {
        host,
        point,
        attached,
        submitted,
        before,
        after,
        session: attached.progress.session,
        grant: attached.progress.grant,
        done,
      };
    }

    /** Submission moves progress from sending to observing without changing any other details. */
    function expectSubmissionPreservesSession(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** Inspect a recovery point with these session probes, operation readers and work reader. */
    const inspectWith = (
      point: RecoveryPoint,
      observe: ReturnType<typeof observer>,
      readers: ReadonlyMap<string, OperationStore["read"]>,
      readWork: WorkReader,
    ) => database().runPromise(inspectRestore(point, observe, readers, readWork));

    /** Inspect a recovery point using the service's remote session observer. */
    const inspect = (service: Options, point: RecoveryPoint) =>
      inspectWith(point, observer(service), readersOf(openCodeReader), readEnrolledWork);

    /** Step until the run has a session and has not yet submitted its prompt. */
    async function attachedSession(host: GuidedHost, ticket: Ticket): Promise<string> {
      const { progress } = await database().runPromise(readGuided(host, ticket));
      if (progress._tag === "send") {
        return progress.session;
      }

      return attachedSession(host, await database().runPromise(stepGuided(host, ticket)));
    }

    /** Open a second run on the controlled executor and stop it before its prompt. */
    async function attachControlled(
      options: Options,
      host: GuidedHost,
      controlled: ReturnType<typeof controlledRuntime>,
      proposal: ReturnType<typeof launch>,
    ) {
      const serving = {
        ...host,
        executors: Result.getOrThrow(createRegistry([controlled.executor()])),
      };

      const first = await startBound(serving, controlledProposal(proposal));

      const lead = await approverClient(options);

      const { ticket } = await database().runPromise(actGuided(lead, first.ticket, "approve"));

      return {
        point: {
          ticket,
          registration: first.definition.registration,
          workflowId: "guided-restart",
        },
        session: await attachedSession(serving, ticket),
      };
    }

    /** Attach a session to a legacy run and to a bound run, then keep one backup of both. */
    async function savedRecords(options: Options, signal: AbortSignal) {
      const { host, proposal, point } = await approve(options, "approved", startLegacy(options));

      await runWorker(options, point.ticket, "before", signal);

      const legacy = {
        point,
        session: await attachedSession(host, point.ticket),
        operationId: await database().runPromise(reservedOperation),
      };

      const controlled = controlledRuntime();

      const bound = await attachControlled(options, host, controlled, proposal);

      return {
        legacy,
        bound,
        controlled,
        intact: backup(),
      };
    }

    /** Inspection observes only unambiguous work, orders the leftovers and never dispatches. */
    function expectAssociation(observed: object, expected: object) {
      expect(observed).toEqual(expected);
    }

    /** Inspection leaves the controlled runtime with its one session and no prompt. */
    function expectNoNewEffects(observed: ReturnType<typeof controlledRuntime>) {
      expect(observed.sessions()).toBe(1);
      expect(observed.prompts()).toBe(0);
    }

    test(
      "conclude about a restored session only what every supplied store agrees on",
      /** Legacy and bound records are observed only when their owner alone identifies the work. */
      async function classifyRestoredSessions({ signal }) {
        await fixture(
          /** Damage one copy of the same backup per row and compare what inspection concludes. */
          async function inspectEveryAssociation({ options, calls }) {
            const { legacy, bound, controlled, intact } = await savedRecords(options, signal);

            for (const row of associations(legacy, bound)) {
              await restore(intact);

              await database().runPromise(row.damage);

              const probe = countingObserver();

              const found = await inspectWith(
                row.point,
                probe.locate,
                row.readers,
                readEnrolledWork,
              );

              expectAssociation(
                {
                  records: row.records,
                  probes: probe.count(),
                  dispatch: found.dispatch,
                  sessions: found.sessions,
                  unmatchedOperations: found.unmatchedOperations,
                },
                {
                  records: row.records,
                  probes: row.probes,
                  dispatch: false,
                  ...row.expected,
                },
              );
            }

            expectServiceCount(calls(), 0);

            expectNoNewEffects(controlled);
          },
        );
      },
      90000,
    );

    test(
      "refuse inspection without the owning store or with an unreadable one",
      /** Neither a missing reader nor a failed read may mean that no operation exists. */
      async function refuseIncompleteStores({ signal }) {
        await fixture(
          /** Inspect the same backup with each incomplete set of readers. */
          async function inspectWithoutEvidence({ options, calls }) {
            const { legacy, bound, controlled, intact } = await savedRecords(options, signal);

            const missingOwner = {
              _tag: "RestoreMismatch",
              reason: "adapter",
            };

            const unreadable = {
              _tag: "RuntimeFailure",
              reason: "UnknownOutcome",
            };

            for (const [point, readers, failure] of [
              [legacy.point, readersOf(["controlled", storeHolding()]), missingOwner],
              [legacy.point, readersOf(["opencode", unreadableStore]), unreadable],
              [
                legacy.point,
                readersOf(openCodeReader, ["controlled", unreadableStore]),
                unreadable,
              ],
              [bound.point, readersOf(openCodeReader), missingOwner],
            ] as const) {
              await restore(intact);

              await database().runPromise(retargetWorkflow(point.ticket));

              const probe = countingObserver();

              const inspection = inspectWith(point, probe.locate, readers, readEnrolledWork);

              await expectInspectionFailure(inspection, failure);

              expectServiceCount(probe.count(), 0);
            }

            expectServiceCount(calls(), 0);

            expectNoNewEffects(controlled);
          },
        );
      },
      90000,
    );

    /** Register Claude Code over one stand-in installation. */
    function standInExecutor({
      executable,
      stateDirectory,
    }: ReturnType<typeof claudeInstallation>) {
      /** Allow every action of the executor. */
      function allow() {
        return true;
      }

      return claudeExecutor({
        executable,
        stateDirectory,
        model: "haiku",
        tools: ["Read", "Edit", "Write"],
        allow,
      });
    }

    /** Step until the run has submitted its prompt. */
    async function submittedRun(host: GuidedHost, ticket: Ticket): Promise<Run> {
      const run = await database().runPromise(readGuided(host, ticket));
      if (run.progress._tag === "observe") {
        return run;
      }

      return submittedRun(host, await database().runPromise(stepGuided(host, run.ticket)));
    }

    /** Keep a backup of a legacy run and of a Claude run whose session is held. */
    async function heldClaude(
      options: Options,
      installation: ReturnType<typeof claudeInstallation>,
      signal: AbortSignal,
    ) {
      // The worker of the legacy run installs the workflow that inspection checks.
      const { host, proposal, point } = await approve(options, "approved", startLegacy(options));

      await runWorker(options, point.ticket, "before", signal);

      await database().runPromise(claudeStore.migrate);

      const claude = standInExecutor(installation);

      const serving = {
        ...host,
        executors: Result.getOrThrow(createRegistry([claude])),
      };

      const settings = launch(proposal.base, 2, {
        kind: "run",
        file: "default.jsonc",
        config: {
          version: 1,
          runtime: {
            adapter: "claude",
          },
        },
      });

      const first = await startBound(serving, {
        ...settings,
        command: controlledProposal(proposal).command,
        inputEvidence: proposal.inputEvidence,
      });

      const lead = await approverClient(options);

      const { ticket } = await database().runPromise(actGuided(lead, first.ticket, "approve"));

      const run = await submittedRun(serving, ticket);

      if (run.progress._tag !== "observe") {
        throw Error("Expected a submitted session");
      }

      return {
        serving,
        claude,
        ticket: run.ticket,
        session: run.progress.session,
        point: {
          ticket: run.ticket,
          registration: first.definition.registration,
          workflowId: "guided-restart",
        },
        intact: backup(),
      };
    }

    /** Locate a restored session through the Claude adapter without a permit to send. */
    function claudeObserver(claude: ReturnType<typeof standInExecutor>) {
      return Effect.fn(
        /** Compare the saved session of the target with the one that the run names. */
        function* locateSaved(run: Run, work: Remote) {
          const target = yield* targetFor(run, work);

          const place = {
            directory: work.lease.path,
            workspace: work.lease.identity,
          };

          const layer = claude.implementation.bind(place, Effect.succeed(false));

          const found = yield* Sessions.pipe(
            Effect.flatMap(
              /** Ask for the saved session of the target. */
              function locateSession(sessions) {
                return sessions.locate(target);
              },
            ),
            Effect.provide(layer),
          );

          return found === work.session ? ("located" as const) : ("unknown" as const);
        },
      );
    }

    /** Name the adapter of the restored Claude run as OpenCode. */
    const rebindToOpenCode = Effect.gen(
      /** Change the saved definition of the Claude run only, with the digest that the table checks. */
      function* changeBinding() {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`with rebound as (
            select project_id,run_id,
              replace(definition,'"adapter":"claude"','"adapter":"opencode"') as definition
            from tessera_guided)
          update tessera_guided as saved set
            definition=rebound.definition,
            digest=encode(sha256(convert_to(rebound.definition,'UTF8')),'hex')
          from rebound
          where saved.project_id=rebound.project_id and saved.run_id=rebound.run_id`;
      },
    );

    test(
      "inspect a restored Claude run only through its own store",
      /** The restored session is located, and no inspection starts a process. */
      async function inspectClaude({ signal }) {
        const installation = claudeInstallation({
          holds: true,
        });

        try {
          await fixture(
            /** Inspect with both readers, without the owner and with another binding. */
            async function inspectCopies({ options }) {
              const held = await heldClaude(options, installation, signal);

              const readers = readersOf(openCodeReader, ["claude", claudeStore.read]);

              /** Restore the backup and point the workflow at the Claude run. */
              async function restoreClaude() {
                await restore(held.intact);

                await database().runPromise(retargetWorkflow(held.ticket));
              }

              await restoreClaude();

              const found = await database().runPromise(
                inspectRestore(held.point, claudeObserver(held.claude), readers, readEnrolledWork),
              );

              await restoreClaude();

              const probe = countingObserver();

              await expectInspectionFailure(
                inspectWith(held.point, probe.locate, readersOf(openCodeReader), readEnrolledWork),
                {
                  _tag: "RestoreMismatch",
                  reason: "adapter",
                },
              );

              await restoreClaude();

              await database().runPromise(rebindToOpenCode);

              // The approval covers the digest of the original definition, so this copy is another run.
              await expectInspectionFailure(
                inspectWith(held.point, probe.locate, readers, readEnrolledWork),
                {
                  _tag: "RestoreMismatch",
                  reason: "snapshot",
                },
              );

              expect(found.sessions).toEqual([
                {
                  session: held.session,
                  submitted: true,
                  state: "located",
                },
              ]);

              expect(found.unmatchedOperations).toEqual([]);

              expectServiceCount(probe.count(), 0);

              expect(installation.starts()).toHaveLength(1);
            },
          );
        } finally {
          installation.dispose();
        }
      },
      90000,
    );

    test(
      "finish a restored Claude run with the start from before the backup",
      /** The released session ends, and the original host continues its ticket. */
      async function continueClaude({ signal }) {
        const installation = claudeInstallation({
          holds: true,
        });

        try {
          await fixture(
            /** Put the backup back without the restore hold, then release and finish. */
            async function finishRestored({ options }) {
              const held = await heldClaude(options, installation, signal);

              await held.intact();

              await reconnect();

              installation.release();

              const submitted = await database().runPromise(readGuided(held.serving, held.ticket));

              await database().runPromise(completedSession(held.serving, submitted));

              /** Step until the run succeeds, at most a bounded number of times. */
              async function finish(ticket: Ticket, remaining: number): Promise<string> {
                const next = await database().runPromise(stepGuided(held.serving, ticket));

                const { progress } = await database().runPromise(readGuided(held.serving, next));
                if (progress._tag === "succeeded") {
                  return progress._tag;
                }

                if (remaining === 0) {
                  return progress._tag;
                }

                return finish(next, remaining - 1);
              }

              expect(await finish(held.ticket, 10)).toBe("succeeded");

              expect(installation.starts()).toHaveLength(1);
            },
          );
        } finally {
          installation.dispose();
        }
      },
      90000,
    );

    /** Keep one backup in which the attempt of the bound run has enrolled and reported work. */
    async function savedWork(options: Options, signal: AbortSignal) {
      const records = await savedRecords(options, signal);

      await database().runPromise(enrollBoundWork(records.bound.point.ticket));

      return {
        ...records,
        intact: backup(),
      };
    }

    /** Inspect the bound run while the controlled store holds its operation. */
    function inspectBound(
      point: RecoveryPoint,
      session: string,
      readWork: WorkReader,
      claims: OperationStore["read"] = storeHolding(),
    ) {
      const boundRecord = {
        operationId: "OP-bound",
        session,
        submitted: false,
      };

      return inspectWith(
        point,
        countingObserver().locate,
        readersOf(["opencode", claims], ["controlled", storeHolding(boundRecord)]),
        readWork,
      );
    }

    /** A restored copy reports these facts about its work and allows no dispatch. */
    function expectWorkReport(
      observed: Awaited<ReturnType<typeof inspect>>,
      work: unknown,
      unmatchedOperations: readonly string[],
    ) {
      expect(observed.dispatch).toBe(false);
      expect(observed.work).toEqual(work);
      expect(observed.unmatchedOperations).toEqual(unmatchedOperations);
    }

    /** Inspection leaves every row of saved work as it was. */
    function expectUnchangedRows(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "report the enrolled work of a restored run without permitting dispatch or changing it",
      /** Report saved work, also once settled, and list operations that the owner does not hold. */
      async function reportRestoredWork({ signal }) {
        await fixture(
          /** Inspect one restored copy and add settled and unmatched work to it step by step. */
          async function inspectSavedWork({ options, calls }) {
            const { legacy, bound, controlled, intact } = await savedWork(options, signal);

            await restore(intact);

            const unenrolled = await inspectWith(
              legacy.point,
              countingObserver().locate,
              readersOf(openCodeReader),
              readEnrolledWork,
            );

            expectWorkReport(unenrolled, [], []);

            await database().runPromise(retargetWorkflow(bound.point.ticket));

            const rows = await database().runPromise(workRows);

            const found = await inspectBound(bound.point, bound.session, readEnrolledWork);

            expectWorkReport(found, restoredWork(childRunning), []);

            expectUnchangedRows(await database().runPromise(workRows), rows);

            await database().runPromise(endChild(bound.point.ticket));

            const settled = await inspectBound(bound.point, bound.session, readEnrolledWork);

            expectWorkReport(settled, restoredWork(childEnded), []);

            await database().runPromise(enrollStrayWork(bound.point.ticket));

            const unmatched = await inspectBound(
              bound.point,
              bound.session,
              readEnrolledWork,
              storeHolding(foreignClaim("OP-claimed")),
            );

            expectUnmatched(unmatched.unmatchedOperations, ["OP-claimed", "OP-lost"]);

            expectServiceCount(calls(), 0);

            expectNoNewEffects(controlled);
          },
        );
      },
      90000,
    );

    /** Operations without a matching record are listed once each, after the present ones. */
    function expectUnmatched(observed: readonly string[], expected: readonly string[]) {
      expect(observed).toEqual(expected);
    }

    test(
      "refuse inspection when the enrolled work cannot be read",
      /** Neither a failed reader nor a damaged row may look like an execution without work. */
      async function refuseUnreadableWork({ signal }) {
        await fixture(
          /** Inspect one restored copy intact, with a failing reader and with a damaged row. */
          async function inspectUnreadableWork({ options, calls }) {
            const { bound, controlled, intact } = await savedWork(options, signal);

            await restore(intact);

            await database().runPromise(retargetWorkflow(bound.point.ticket));

            const found = await inspectBound(bound.point, bound.session, readEnrolledWork);

            expectWorkReport(found, restoredWork(childRunning), []);

            await expectInspectionFailure(
              inspectBound(bound.point, bound.session, failingWorkReader),
              {
                _tag: "WorkUnreadable",
              },
            );

            await database().runPromise(damageReport);

            await expectInspectionFailure(
              inspectBound(bound.point, bound.session, readEnrolledWork),
              {
                _tag: "RuntimeFailure",
                reason: "UnknownOutcome",
              },
            );

            expectServiceCount(calls(), 0);

            expectNoNewEffects(controlled);
          },
        );
      },
      90000,
    );

    /**
     * Check that recovery uncertainty blocks the requested operation.
     * @param observed - Pending guided operation.
     * @param expected - Required uncertainty fields.
     * @returns Resolves only if the rejection matches the expected failure.
     */
    async function expectUncertainOperation(observed: Promise<unknown>, expected: object) {
      await expect(observed).rejects.toMatchObject(expected);
    }

    test(
      "roll a restored v4 store forward without replacing artifact bytes",
      /** Upgrading a restored version 4 store preserves the original artifact bytes. */
      async function upgradeRestoredArtifactStore() {
        await database().runPromise(beforeClientCommands);

        const original = new TextEncoder().encode("retained input");

        const ref = await database().runPromise(storeArtifact(owner, original, 60));

        await restore(backup());

        expectRemainingMigrations(await database().runPromise(migrate), [
          [5, "client_commands"],
          [6, "imports"],
          [7, "host_operations"],
          [8, "run_sources"],
          [9, "review_requests"],
          [10, "feedback_receipts"],
          [11, "webhook_inbox"],
          [12, "pending_decisions"],
          [13, "triggers"],
          [14, "browser_checks"],
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        expectOriginalArtifactBytes(
          await database().runPromise(readArtifact(owner, ref)),
          original,
        );

        expectNoFurtherMigrations(await database().runPromise(migrate), []);
      },
      30000,
    );

    /** The restored store applies only the migrations that follow version 4. */
    function expectRemainingMigrations(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The owner reads the exact artifact bytes stored before restoration. */
    function expectOriginalArtifactBytes(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** A second migration pass applies no changes. */
    function expectNoFurtherMigrations(observed: unknown, expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    /** Name the execution of one stored issue source. */
    function sourceKey(run: string) {
      return {
        projectId: owner.projectId,
        runId: `RUN-${run}`,
        executionId: `EXEC-${run}`,
      };
    }

    /** Store one execution and the captured issue that it started from. */
    function insertSource(run: string) {
      return insertSourcedExecution({
        projectId: owner.projectId,
        actorId: owner.actorId,
        run,
        source: savedIssue(),
      });
    }

    /** Name the removal of the text of the first execution. */
    function removalOfFirst() {
      return {
        ...sourceKey("a"),
        actorId: owner.actorId,
        requestId: "REQUEST-remove-a",
        reason: "The issue quoted a private address.",
      };
    }

    test(
      "remove a text again in a copy from before its removal",
      /** The repeated removal keeps the version and digest, and spares the other record. */
      async function repeatRemovalAfterRestore() {
        await database().runPromise(migrate);

        await database().runPromise(insertSource("a"));

        await database().runPromise(insertSource("b"));

        const earlier = backup();

        const first = await database().runPromise(removeRunSource(removalOfFirst()));

        await restore(earlier);

        const returned = await database().runPromise(loadRunSource(sourceKey("a")));

        // The copy does not know about the removal and holds the text again.
        expectKeptSource(returned.source, savedIssue());

        // The recovery order commits the hold before the migration. `restore` did so already.
        await database().runPromise(holdRestore);

        expectNoFurtherMigrations(await database().runPromise(migrate), []);

        const repeated = await database().runPromise(removeRunSource(removalOfFirst()));

        expectRepeatedReceipt(repeated, first);

        // The repeated removal ran on the held copy and did not release it.
        await database().runPromise(requireDatabase("held"));

        await expectRemovedSource(database().runPromise(loadRunSource(sourceKey("a"))));

        const kept = await database().runPromise(loadRunSource(sourceKey("b")));

        expectKeptSource(kept.source, savedIssue());
      },
      30000,
    );

    /** Only the time of a repeated removal may differ from its first receipt. */
    function expectRepeatedReceipt(observed: object, first: object) {
      expect(observed).toEqual({
        ...first,
        removedAt: expect.any(Number),
      });
    }

    test(
      "restore a backup made after a removal with the text still removed",
      /** The other record of the same backup loads unchanged. */
      async function restoreRemovedSource() {
        await database().runPromise(migrate);

        await database().runPromise(insertSource("a"));

        await database().runPromise(insertSource("b"));

        await database().runPromise(removeRunSource(removalOfFirst()));

        await restore(backup());

        await expectRemovedSource(database().runPromise(loadRunSource(sourceKey("a"))));

        const kept = await database().runPromise(loadRunSource(sourceKey("b")));

        expectKeptSource(kept.source, savedIssue());
      },
      30000,
    );

    /** The restored record says that its text was removed. */
    async function expectRemovedSource(observed: Promise<unknown>) {
      await expect(observed).rejects.toMatchObject({
        _tag: "RunSourceRefused",
        reason: "Removed",
      });
    }

    /** A record that was not removed keeps its captured text. */
    function expectKeptSource(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "hold an earlier approval even with no operations in the restored ledger",
      /** The restore hold blocks earlier approvals even when the ledger contains no operations. */
      async function blockApprovalWithEmptyLedger() {
        await fixture(
          /** Restore the earlier approval, then try advancing it and starting both proposals. */
          async function retryStartsAfterRestore({ options, calls }) {
            const { host, ticket, proposal, point } = await approve(options);

            await expectInspectionFailure(inspect(options, point), {
              reason: "Uncertain",
            });

            const frozen = backup();

            const command = {
              ...proposal.command,
              runId: "RUN-new",
              requestId: "REQUEST-new",
              executionId: "EXEC-new",
            };

            const fresh = {
              ...proposal,
              command,
            };

            const started = await database().runPromise(startGuided(host, fresh));

            expectFreshRunWaiting(started.progress._tag, "waiting");

            await database().runPromise(stepGuided(host, ticket));

            await restore(frozen);

            expectLedgerSize(await database().runPromise(operationCount), 0);

            await expectUncertainOperation(database().runPromise(stepGuided(host, ticket)), {
              reason: "Uncertain",
            });

            for (const input of [fresh, proposal]) {
              await expectUncertainOperation(database().runPromise(startGuided(host, input)), {
                reason: "Uncertain",
              });
            }

            expectLedgerSize(await database().runPromise(operationCount), 0);

            expectServiceCount(calls(), 0);
          },
          "complete",
        );
      },
      60000,
    );

    /**
     * Check why inspection cannot confirm the recovery point.
     * @param observed - Pending inspection.
     * @param expected - Required failure fields.
     * @returns Resolves only if the rejection matches the expected failure.
     */
    async function expectInspectionFailure(observed: ReturnType<typeof inspect>, expected: object) {
      await expect(observed).rejects.toMatchObject(expected);
    }

    /** The fresh proposal enters the waiting stage before restoration. */
    function expectFreshRunWaiting(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /**
     * Check the operation count before or after retrying a restored run.
     * @param observed - Rows in the operation ledger at this recovery step.
     * @param expected - Count permitted by the dispatch hold.
     * @returns Nothing; a missing or unexpected operation fails the scenario.
     */
    function expectLedgerSize(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    /** An attached session can be located beyond the fence without submitting work. */
    function unsubmittedSession(ticket: Ticket, session: string) {
      return {
        ticket,
        dispatch: false,
        evidence: "available",
        work: [],
        unmatchedOperations: [],
        sessions: [
          {
            session,
            submitted: false,
            state: "located",
          },
        ],
      };
    }

    /** Detachment leaves an unmatched operation and no reliable submission state. */
    function detachedSession(operationId: string, session: string) {
      return {
        unmatchedOperations: [operationId],
        sessions: [
          {
            session,
            submitted: null,
            state: "unknown",
          },
        ],
      };
    }

    /** The turn of the first attempt, as its host reported it before the copy was made. */
    function settledTurn(grant: string, session: string) {
      const attemptId = `ATTEMPT-${grant}-1`;

      return {
        attemptId,
        native: new Map([
          [
            session,
            {
              session,
            },
          ],
        ]),
        record: {
          cancelled: false,
          observations: [
            {
              key: session,
              outcome: "succeeded",
              process: "exited",
            },
          ],
          units: [
            {
              attemptId,
              key: session,
              kind: "turn",
              needs: "outcome",
              operationId: `OP-${grant}-1`,
            },
          ],
        },
      };
    }

    /** A submitted session reconciles as complete without another dispatch. */
    function submittedSession(ticket: Ticket, grant: string, session: string) {
      return {
        ticket,
        dispatch: false,
        evidence: "available",
        work: [settledTurn(grant, session)],
        unmatchedOperations: [],
        sessions: [
          {
            session,
            submitted: true,
            state: "completed",
          },
        ],
      };
    }

    /** Retain the same service and credentials while revoking remote access. */
    function withoutSessionAccess(service: Options) {
      return {
        ...service,
        /** Deny every request to the session service. */
        allow: () => false,
      };
    }

    /**
     * Compare the full session recovered from the operation ledger.
     * @param observed - Inspected recovery point.
     * @param expected - Required session record.
     * @returns Nothing; a mismatch fails the test.
     */
    function expectRestoredSession(
      observed: Awaited<ReturnType<typeof inspect>>,
      expected: unknown,
    ) {
      expect(observed).toEqual(expected);
    }

    /**
     * Check recovery details for incomplete session or review evidence.
     * @param observed - Inspected recovery point.
     * @param expected - Required recovery fields.
     * @returns Nothing; a mismatch fails the test.
     */
    function expectRestoreDetails(observed: Awaited<ReturnType<typeof inspect>>, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Revoking access leaves submission recorded but makes the session state unknown. */
    function expectUnknownSessionAfterRevocation(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /**
     * Check whether inspection could recover all required evidence.
     * @param observed - Evidence status reported for the restored point.
     * @param expected - Availability implied by the surviving artifacts.
     * @returns Nothing; an unexpected status fails the scenario.
     */
    function expectEvidenceAvailability(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    test(
      "locate a session beyond a stale fence and reconcile a submitted prompt without redispatch",
      /** Recovery locates sessions beyond stale fences and reconciles submitted prompts without resending them. */
      async function reconcileWithoutResending({ signal }) {
        await fixture(
          /** Compare service call counts before and after inspecting both restored checkpoints. */
          async function inspectBothSubmissionCheckpoints({ options, calls }) {
            const { before, after, attached, submitted, host, point, session, grant } =
              await checkpoints(options, signal);

            expectServiceCount(calls(), 1);

            await restore(before);

            const staleStep = database().runPromise(stepGuided(host, attached.ticket));

            await expectUncertainOperation(staleStep, {
              reason: "Uncertain",
            });

            const located = await inspect(options, point);

            expectRestoredSession(located, unsubmittedSession(attached.ticket, session));

            const [lost] = await database().runPromise(loseAttachment);
            if (!lost) {
              throw Error("Missing operation");
            }

            const detached = await inspect(options, point);

            expectRestoreDetails(detached, detachedSession(lost.operation_id, session));

            await restore(after);

            const submittedStep = database().runPromise(stepGuided(host, submitted.ticket));

            await expectUncertainOperation(submittedStep, {
              reason: "Uncertain",
            });

            const completed = await inspect(options, point);

            expectRestoredSession(completed, submittedSession(submitted.ticket, grant, session));

            const restricted = await inspect(withoutSessionAccess(options), point);

            expectUnknownSessionAfterRevocation(restricted.sessions, [
              {
                session,
                submitted: true,
                state: "unknown",
              },
            ]);

            await database().runPromise(loseInputPin);

            const missing = await inspect(options, point);

            expectEvidenceAvailability(missing.evidence, "unavailable");

            expectServiceCount(calls(), 1);
          },
          "complete",
        );
      },
      90000,
    );

    test(
      "detect a lost intermediate or terminal report after exhausting corrections",
      /** Recovery detects missing intermediate or final reports after correction attempts run out. */
      async function detectMissingCorrectionReports({ signal }) {
        await fixture(
          /** Exhaust correction attempts, then test recovery with each report missing separately. */
          async function removeEachReviewReport({ options, calls }) {
            const { host, ticket, point } = await approve(options, "needs correction");

            // A worker stops while a session is running. Settle both attempts before the last run.
            await submitAttempt(options, host, ticket, signal);

            await submitAttempt(options, host, ticket, signal);

            await runWorker(options, ticket, "never", signal);

            const done = await database().runPromise(readGuided(host, ticket));

            expectCorrectionLimitFailure(done.progress, {
              _tag: "failed",
              reason: "exhausted",
            });

            const reports = await database().runPromise(reviewReports);

            /** Return the report digest from one guided review step. */
            function reviewReportDigest({ report }: NonNullable<typeof reports>[number]) {
              return report;
            }

            /** Compare review report digests in their stored order. */
            function reviewDigests() {
              return reports.map(reviewReportDigest);
            }

            expectTwoDistinctReports(new Set(reviewDigests()).size, 2);

            const intact = backup();

            await restore(intact);

            expectEvidenceAvailability((await inspect(options, point)).evidence, "available");

            for (const { report } of reports) {
              await restore(intact);

              await database().runPromise(eraseReview(report));

              await restore(backup());

              const damaged = await inspect(options, point);

              expectRestoreDetails(damaged, {
                evidence: "unavailable",
                dispatch: false,
              });
            }

            expectServiceCount(calls(), 2);
          },
          "complete",
        );
      },
      90000,
    );

    /** The guided run fails because it exhausts all correction attempts. */
    function expectCorrectionLimitFailure(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The review steps record exactly two distinct report digests. */
    function expectTwoDistinctReports(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    /** Resolve the projection associated with the restored run. */
    async function statusTarget(host: GuidedHost, ticket: Ticket) {
      const { state } = await Effect.runPromise(provision(host.project, host.project.root));

      return {
        state,
        projectId: ticket.projectId,
        runId: ticket.runId,
      };
    }

    /** The restored run shows degraded health without its report. */
    function expectDegradedRunStatus(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /** Repair marks status current at snapshot version 4 while keeping dispatch disabled. */
    function expectCurrentStatusWithoutDispatch(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Replace the registration while preserving the original ticket. */
    function foreignRegistration(point: RecoveryPoint) {
      return {
        ...point,
        registration: "0".repeat(64),
      };
    }

    /** Keep the registration and select a different invocation cursor. */
    function foreignInvocation(point: RecoveryPoint) {
      return {
        ...point,
        ticket: {
          ...point.ticket,
          cursor: 1,
        },
      };
    }

    test(
      "surface a lost report even after projection repair, reject foreign snapshots and version drift",
      /** Recovery detects missing reports after status repair and rejects foreign snapshots or version mismatches. */
      async function rejectInconsistentRecoveryPoints({ signal }) {
        await fixture(
          /** Use the same checkpoints to test report loss, identity mismatches, and version changes. */
          async function inspectDamagedRecoveryPoints({ options, calls }) {
            const { host, point, done, after } = await checkpoints(options, signal);

            const target = await statusTarget(host, done.ticket);

            await database().runPromise(loseReport);

            await restore(backup());

            const degraded = await database().runPromise(readStatus(target));

            expectDegradedRunStatus(degraded.health, "degraded");

            const repaired = await database().runPromise(repairStatus(target));

            expectCurrentStatusWithoutDispatch(repaired, {
              health: "current",
              dispatch: false,
              snapshot: {
                version: 4,
              },
            });

            const repairedRun = await inspect(options, point);

            expectRestoreDetails(repairedRun, {
              ticket: done.ticket,
              dispatch: false,
              evidence: "unavailable",
            });

            const step = database().runPromise(stepGuided(host, done.ticket));

            await expectUncertainOperation(step, {
              reason: "Uncertain",
            });

            await expectInspectionFailure(inspect(options, foreignRegistration(point)), {
              reason: "snapshot",
            });

            await expectInspectionFailure(inspect(options, foreignInvocation(point)), {
              reason: "workflow",
            });

            for (const [change, reason] of [
              [changeVersion, "workflow"],
              [changeEngine, "schema"],
              [changeSchema, "schema"],
              [Effect.gen(loseImportsMigration), "schema"],
              [Effect.gen(loseHostOperationsMigration), "schema"],
            ] as const) {
              await restore(after);

              await database().runPromise(change);

              await restore(backup());

              await expectInspectionFailure(inspect(options, point), {
                reason,
              });

              const retry = database().runPromise(stepGuided(host, point.ticket));

              await expectUncertainOperation(retry, {
                reason: "Uncertain",
              });
            }

            expectServiceCount(calls(), 1);
          },
          "complete",
        );
      },
      90000,
    );
  },
);
