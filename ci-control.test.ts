import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Effect, Exit, Redacted, Result, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { childExit, stopChild } from "./api/cli-fixture.ts";
import type { HostIntent } from "./core/host-operation.ts";
import { sha256 } from "./digest.ts";
import {
  confirmThenWait,
  countingStore,
  expectCheckedLast,
  failedChecks,
  failingStatement,
  lastCheckMoments,
  revokedCheck,
  storeAfterMark,
  storeCheckedBy,
  watchLastCheck,
  type ConfirmStep,
  type LastCheck,
  type LastCheckMoment,
} from "./last-check-fixture.ts";
import { expectUnsentRefusal } from "./host-outcome-fixture.ts";
import { launchArguments } from "./launch.ts";
import { ciPlan, previewCi, readCi, startCi, type CiServices } from "./orchestration/ci-control.ts";
import {
  approvalFacts,
  approveWrite,
  callerSteppingBeforeFacts,
  ownerServices,
  projectId,
  replaceDecisions,
  savedBinding,
  type OwnerAuthority,
  type OwnerFacts,
} from "./owner-fixture.ts";
import { approvesIntent, decodeApproval } from "./policies/approval.ts";
import { hostInputDigest } from "./policies/host-write.ts";
import {
  ciDefinition,
  ciHost,
  ciRevisions,
  ciSite,
  type CiForm,
} from "./runtime/ci-control-fixture.ts";
import {
  firstSite,
  repositoryServers,
  syntheticToken,
  type LoopbackServer,
  type ReceivedRequest,
} from "./runtime/repository-host-fixture.ts";
import { RepositoryFailure } from "./runtime/repository-host.ts";
import { migrate } from "./state/migrations.ts";
import { decideApproval } from "./state/postgres-approvals.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { hostOperationStore, readRunOperations } from "./state/postgres-host-operations.ts";

const moved = "e".repeat(40);

/** List both wire formats. */
const forms: readonly CiForm[] = ["github", "controlled"];

/** Start the controlled servers. They close when the test ends. */
function openServers() {
  const scope = Effect.runSync(Scope.make());

  /** Close the servers. */
  function close() {
    return Effect.runPromise(Scope.close(scope, Exit.void));
  }

  onTestFinished(close);

  return Effect.runPromise(Scope.provide(repositoryServers(), scope));
}

/** Require that nothing but reads and starts reached the host. */
function expectOnlyStarts(requests: readonly ReceivedRequest[]) {
  for (const { method, path } of requests) {
    if (method !== "GET") {
      expect(method).toBe("POST");

      expect(path).toMatch(/\/(dispatches|launches)$/u);
    }
  }
}

/** Build a host with the workflow and save the binding of its repository. */
async function openWorld(form: CiForm = "github") {
  const servers = await openServers();

  const ci = ciHost(servers, form);

  /** Check every request of the test when it ends. */
  function checkRequests() {
    expectOnlyStarts(ci.forge.requests());
  }

  onTestFinished(checkRequests);

  const facts: OwnerFacts = {
    role: "implementer",
    readable: new Set([ciSite.alias]),
  };

  const destination = await savedBinding(ci.host, facts, {
    alias: ciSite.alias,
  });

  return {
    servers,
    ci,
    facts,
    destination,
  };
}

/** Receive the host and the binding of one test. */
type World = Awaited<ReturnType<typeof openWorld>>;

/** Receive one request for a CI action. */
type Request = Parameters<typeof startCi>[0];

/** Receive a request for a start. */
type Start = Extract<
  Request,
  {
    /** Select a start. */
    readonly action: "ci.run";
  }
>;

/** Identify who asks, with the given request ID and run. */
function requested({ destination }: World, requestId: string, runId = "RUN-a") {
  return {
    projectId,
    actorId: "ACTOR-owner",
    requestId,
    runId,
    destination,
  };
}

/** Ask to start the workflow at `main`, with some fields replaced. */
function startRequest(world: World, changes: Partial<Start> = {}): Start {
  return {
    ...requested(world, "REQUEST-start"),
    action: "ci.run",
    workflowId: "466375730",
    target: {
      kind: "branch",
      ref: "main",
      revision: ciRevisions.main,
    },
    inputs: {
      operation: "op-1",
      mode: "pass",
    },
    ...changes,
  };
}

/** Supply the decisions and the provider of the host. */
function planServices({ ci, destination }: World) {
  return {
    decisions: [ci.decision(projectId)],
    providers: new Map([[destination.binding.adapter, ci.provider]]),
  };
}

/** Supply the real store and the present facts, with some services replaced. */
function servicesFor(
  world: World,
  authority: OwnerAuthority,
  changes: Partial<CiServices> = {},
): CiServices {
  return {
    ...ownerServices(world.facts, authority),
    host: world.ci.host,
    ...planServices(world),
    operations: readRunOperations,
    ...changes,
  };
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the listed fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Require a value to be absent from a text. */
function expectWithout(text: string, secret: string) {
  expect(text).not.toContain(secret);
}

/** Locate the program that performs one start in a process of its own. */
const startProgram = fileURLToPath(new URL("ci-start-process-fixture.ts", import.meta.url));

/** Register the tests of CI actions against a real journal. */
function testCiControl({ database, reconnect, connection }: DatabaseFixture) {
  /** Create the tables of the test. */
  async function prepare() {
    await database().runPromise(migrate);
  }

  beforeEach(prepare);

  /** Plan one request, with some services replaced, because the payload names the decision. */
  function intentOf(world: World, request: Request, changes: Partial<CiServices> = {}) {
    const services = {
      ...planServices(world),
      ...changes,
    };

    return Result.getOrThrow(ciPlan(request, services)).intent;
  }

  /** Ask for an approval of the planned action and consume it. */
  function approve(world: World, request: Request, changes: Partial<CiServices> = {}) {
    return approveWrite(database, intentOf(world, request, changes));
  }

  /** Start and receive the receipt or the failure as a value. */
  function start(
    world: World,
    request: Request,
    authority: OwnerAuthority,
    changes: Partial<CiServices> = {},
  ) {
    const call = startCi(request, authority, servicesFor(world, authority, changes));

    return database().runPromise(Effect.result(call));
  }

  /** Start and require a receipt. */
  async function receiptOf(...asked: Parameters<typeof start>) {
    return Result.getOrThrow(await start(...asked));
  }

  /** Name the owner as the reader of the run that every start of these tests belongs to. */
  function readerOf(world: World): Parameters<typeof readCi>[0] {
    return intentOf(world, startRequest(world));
  }

  /** Read the CI operations of one run. */
  function read(world: World, authority: OwnerAuthority, changes: Partial<CiServices> = {}) {
    const call = readCi(readerOf(world), servicesFor(world, authority, changes));

    return database().runPromise(Effect.result(call));
  }

  /** Read every row of one table. */
  async function rowsOf(
    table:
      /** Read the operations. */
      | "tessera_host_operations"
      /** Read the audit. */
      | "tessera_audit"
      /** Read the approvals. */
      | "tessera_approvals",
  ) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(sql`select * from ${sql(table)}`);
  }

  test.each(forms)(
    "starts one run on the %s host and never again",
    /** Repeat the command, also after a restart. */
    async function startOnce(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      const receipt = await receiptOf(world, request, authority);

      expectFields(receipt, {
        action: "ci.run",
        result: "published",
        reason: null,
        operationId: authority.grant,
        hostRun: {
          id: "51600000001",
          attempt: 1,
          revision: ciRevisions.main,
        },
      });

      expectFields(world.ci.forge.launches(), [
        {
          method: "POST",
        },
      ]);

      expectFields(JSON.parse(world.ci.forge.launches()[0]?.body ?? "null"), {
        [form === "github" ? "inputs" : "variables"]: {
          operation: "op-1",
          mode: "pass",
        },
      });

      expectEqual(await receiptOf(world, request, authority), receipt);

      await reconnect();

      expectEqual(await receiptOf(world, request, authority), receipt);

      expectEqual(world.ci.forge.launches().length, 1);
    },
  );

  test.each(forms)(
    "sends once for two clients with one request and twice for two requests on the %s host",
    /** Each request has its own approval. */
    async function raceClients(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      await Promise.all([start(world, request, authority), start(world, request, authority)]);

      expectEqual(world.ci.forge.launches().length, 1);

      const other = startRequest(world, {
        requestId: "REQUEST-other",
      });

      const renewed = await approve(world, other);

      expectFields(await receiptOf(world, other, renewed), {
        result: "published",
      });

      expectEqual(world.ci.forge.runs().length, 2);
    },
  );

  /** Describe a refusal that needs no request to the host. */
  type Withheld = {
    /** Name the cause in the title. */
    readonly cause: string;

    /** Name the reported reason. */
    readonly reason: string;

    /** Build the refused request. */
    readonly refused?: (world: World) => Request;

    /** Replace the recorded decisions. */
    readonly decisions?: (world: World) => CiServices["decisions"];
  };

  /** Record the decision of the sample workflow with some fields replaced. */
  function recorded(changes: Parameters<World["ci"]["decision"]>[1]) {
    /** Build the list of decisions. */
    return function decisions({ ci }: World) {
      return [ci.decision(projectId, changes)];
    };
  }

  /** Ask for a start with some fields replaced. */
  function changed(changes: Partial<Start>) {
    /** Build the request. */
    return function refused(world: World) {
      return startRequest(world, changes);
    };
  }

  /** Ask for a retry of the whole run, of the failed jobs or of one job. */
  function retried(
    scope: Extract<
      Request,
      {
        /** Select a retry. */
        readonly action: "ci.retry";
      }
    >["scope"],
  ) {
    /** Build the request. */
    return function refused(world: World): Request {
      return {
        ...requested(world, "REQUEST-start"),
        action: "ci.retry",
        hostRun: {
          id: "51600000001",
          attempt: 1,
        },
        scope,
      };
    };
  }

  /** Ask to stop a run. */
  function cancelled(world: World): Request {
    return {
      ...requested(world, "REQUEST-start"),
      action: "ci.cancel",
      hostRun: {
        id: "51600000001",
        attempt: 1,
      },
    };
  }

  /** Record no decision. */
  function none() {
    return [];
  }

  /** Name a fork as the selected change of the destination. */
  function forked(world: World): Request {
    return startRequest(world, {
      destination: {
        ...world.destination,
        object: {
          kind: "change",
          number: 21,
          sourceRepositoryId: "102",
          targetRepositoryId: ciSite.repositoryId,
        },
      },
    });
  }

  /** Record the decision for a project that does not ask. */
  function otherProject({ ci }: World) {
    return [ci.decision("PROJECT-other")];
  }

  const withheldCases: readonly Withheld[] = [
    {
      cause: "no decision",
      reason: "notAdopted",
      decisions: none,
    },
    {
      cause: "a decision for another project",
      reason: "notAdopted",
      decisions: otherProject,
    },
    {
      cause: "a decision for another account",
      reason: "notAdopted",
      decisions: recorded({
        principalId: "999",
      }),
    },
    {
      cause: "a decision for another repository",
      reason: "notAdopted",
      decisions: recorded({
        repositoryId: "999",
      }),
    },
    {
      cause: "a decision for another API root",
      reason: "notAdopted",
      decisions: recorded({
        apiRoot: "https://other.example.test/api/v3",
      }),
    },
    {
      cause: "a decision for a retry only",
      reason: "notAdopted",
      decisions: recorded({
        action: "ci.retry",
      }),
    },
    {
      cause: "a pinned commit",
      reason: "exactCommit",
      refused: changed({
        target: {
          kind: "commit",
          revision: ciRevisions.main,
        },
      }),
    },
    {
      cause: "a fork",
      reason: "fork",
      refused: forked,
    },
    {
      cause: "another workflow",
      reason: "workflow",
      refused: changed({
        workflowId: "466375731",
      }),
    },
    {
      cause: "another branch",
      reason: "ref",
      refused: changed({
        target: {
          kind: "branch",
          ref: "feature/one",
          revision: ciRevisions.feature,
        },
      }),
    },
    {
      cause: "a missing input",
      reason: "inputs",
      refused: changed({
        inputs: {
          operation: "op-1",
        },
      }),
    },
    {
      cause: "an additional input",
      reason: "inputs",
      refused: changed({
        inputs: {
          operation: "op-1",
          mode: "pass",
          extra: "1",
        },
      }),
    },
    {
      cause: "an unfit input",
      reason: "inputs",
      refused: changed({
        inputs: {
          operation: "op-1",
          mode: "slow",
        },
      }),
    },
    {
      cause: "a retry of the run",
      reason: "attemptUnbound",
      refused: retried({
        kind: "all",
      }),
    },
    {
      cause: "a retry of the failed jobs",
      reason: "attemptUnbound",
      refused: retried({
        kind: "failed",
      }),
    },
    {
      cause: "a retry of one job",
      reason: "attemptUnbound",
      refused: retried({
        kind: "job",
        jobId: "7",
      }),
    },
    {
      cause: "a cancellation",
      reason: "attemptUnbound",
      refused: cancelled,
    },
  ];

  /** Repeat each row of a table for both wire formats. */
  function inEveryForm<Row extends object>(rows: readonly Row[]) {
    /** Name the wire format in every row. */
    function rowsOfForm(form: CiForm) {
      /** Add the wire format to one row. */
      function withForm(row: Row) {
        return {
          ...row,
          form,
        };
      }

      return rows.map(withForm);
    }

    return forms.flatMap(rowsOfForm);
  }

  test.each(inEveryForm(withheldCases))(
    "withholds a start for $cause on the $form host before any request",
    /** The refused request has its own approval. The sound request is the control. */
    async function withhold({ form, reason, refused, decisions }) {
      const world = await openWorld(form);

      const request = refused?.(world) ?? startRequest(world);

      const changes = decisions
        ? {
            decisions: decisions(world),
          }
        : {};

      const authority = await approve(world, request, changes);

      const requests = world.ci.forge.requests().length;

      const audited = (await rowsOf("tessera_audit")).length;

      expectFields(await receiptOf(world, request, authority, changes), {
        result: "refused",
        reason,
        operationId: null,
        hostRun: null,
      });

      expectFields(await previewOf(world, request, authority, changes), {
        success: {
          reason,
        },
      });

      expectEqual(world.ci.forge.requests().length, requests);

      expectEqual(await rowsOf("tessera_host_operations"), []);

      expectEqual((await rowsOf("tessera_audit")).length, audited + 1);

      const sound = startRequest(world, {
        requestId: "REQUEST-sound",
      });

      expectFields(await receiptOf(world, sound, await approve(world, sound)), {
        result: "published",
      });
    },
  );

  /** Preview and receive the preview or the failure as a value. */
  function previewOf(
    world: World,
    request: Request,
    authority: OwnerAuthority,
    changes: Partial<CiServices> = {},
  ) {
    const call = previewCi(request, servicesFor(world, authority, changes));

    return database().runPromise(Effect.result(call));
  }

  /** Change the host so that it refuses, and give the services that the case replaces. */
  type HostCause = (world: World) => Partial<CiServices>;

  /** Show the workflow as disabled. */
  function disable({ ci }: World): Partial<CiServices> {
    ci.forge.changeWorkflow({
      active: false,
    });

    return {};
  }

  /** Show the workflow with another path. */
  function relocate({ ci }: World): Partial<CiServices> {
    ci.forge.changeWorkflow({
      path: ".github/workflows/other.yml",
    });

    return {};
  }

  /** Delete the branch. */
  function deleteBranch({ ci }: World): Partial<CiServices> {
    ci.forge.moveBranch("main", null);

    return {};
  }

  /** Move the branch. */
  function moveBranch({ ci }: World): Partial<CiServices> {
    ci.forge.moveBranch("main", moved);

    return {};
  }

  /** Change the definition at the same path. */
  function rewrite({ ci }: World): Partial<CiServices> {
    ci.forge.define(ciRevisions.main, `${ciDefinition}# changed\n`);

    return {};
  }

  /** Remove the definition. */
  function remove({ ci }: World): Partial<CiServices> {
    ci.forge.define(ciRevisions.main, null);

    return {};
  }

  /** Define a text and record exactly its digest, so that only the text can be refused. */
  function recordText(text: string): HostCause {
    /** Build the decision for the text. */
    return function arrange({ ci }: World) {
      ci.forge.define(ciRevisions.main, text);

      return {
        decisions: [
          ci.decision(projectId, {
            workflow: {
              id: "466375730",
              path: ".github/workflows/inert.yml",
              digest: sha256(text),
            },
          }),
        ],
      };
    };
  }

  const hostCauses = [
    {
      cause: "an inactive workflow",
      reason: "workflow",
      arrange: disable,
    },
    {
      cause: "another path",
      reason: "workflow",
      arrange: relocate,
    },
    {
      cause: "a missing branch",
      reason: "ref",
      arrange: deleteBranch,
    },
    {
      cause: "a moved branch",
      reason: "moved",
      arrange: moveBranch,
    },
    {
      cause: "a changed definition",
      reason: "definition",
      arrange: rewrite,
    },
    {
      cause: "no definition",
      reason: "definition",
      arrange: remove,
    },
    {
      cause: "a text with secrets",
      reason: "secrets",
      arrange: recordText(`${ciDefinition}# \${{ secrets.TOKEN }}\n`),
    },
    {
      cause: "an unpinned reference",
      reason: "definition",
      arrange: recordText(`${ciDefinition}      - uses: actions/checkout@v4\n`),
    },
  ];

  test.each(inEveryForm(hostCauses))(
    "sends nothing and previews $reason for $cause on the $form host",
    /** An unchanged second host is the control. */
    async function refuseAfterRead({ form, reason, arrange }) {
      const control = await openWorld(form);

      const sound = startRequest(control, {
        requestId: "REQUEST-control",
      });

      expectFields(await previewOf(control, sound, await approve(control, sound)), {
        success: {
          reason: null,
        },
      });

      const world = await openWorld(form);

      const request = startRequest(world);

      const changes = arrange(world);

      const authority = await approve(world, request, changes);

      expectFields(await previewOf(world, request, authority, changes), {
        success: {
          reason,
        },
      });

      expectEqual(await rowsOf("tessera_host_operations"), []);

      expectFields(await receiptOf(world, request, authority, changes), {
        result: "refused",
        reason,
        hostRun: null,
      });

      expectEqual(world.ci.forge.launches(), []);
    },
  );

  /** Receive one recorded decision. */
  type Decision = ReturnType<World["ci"]["decision"]>;

  /** Give the decisions that replace the recorded one. */
  type DecisionChange = (decision: Decision) => readonly Decision[];

  /**
   * Start while the decisions change after the reservation, which the first request for access
   * facts follows, and start again with the original decision.
   */
  async function startAcrossReservation(change: DecisionChange) {
    const world = await openWorld();

    const request = startRequest(world);

    const authority = await approve(world, request);

    const decision = world.ci.decision(projectId);

    const decisions = [decision];

    const { caller: readerOf } = ownerServices(world.facts, authority);

    /** Put the decisions of the case in place of the recorded ones. */
    function applyChange() {
      replaceDecisions(decisions, change(decision));
    }

    /** Change the decisions before the facts of the repository resolve. */
    function beforeFacts() {
      return Effect.sync(applyChange);
    }

    const changed = await receiptOf(world, request, authority, {
      decisions,
      caller: callerSteppingBeforeFacts(readerOf, beforeFacts),
    });

    const launches = world.ci.forge.launches().length;

    const rows = await rowsOf("tessera_host_operations");

    const restored = await receiptOf(world, request, authority);

    return {
      world,
      authority,
      changed,
      launches,
      rows,
      restored,
    };
  }

  /** Require a stored operation that nothing sent, and one run with the original decision. */
  function expectStoredThenStarted(
    observed: Awaited<ReturnType<typeof startAcrossReservation>>,
    reason: string,
  ) {
    expectFields(observed.changed, {
      result: "refused",
      reason,
      operationId: null,
      stored: true,
    });

    expectEqual(observed.launches, 0);

    expectFields(observed.rows, [
      {
        state: "recorded",
      },
    ]);

    expectFields(observed.restored, {
      result: "published",
      operationId: observed.authority.grant,
    });

    expectEqual(observed.world.ci.forge.launches().length, 1);
  }

  /** Withdraw the decision of the workflow. */
  function withdrawn(): readonly Decision[] {
    return [];
  }

  /** Record another definition for the workflow. */
  function redefined(decision: Decision): readonly Decision[] {
    return [
      {
        ...decision,
        workflow: {
          ...decision.workflow,
          digest: sha256("another definition"),
        },
      },
    ];
  }

  const decisionChanges = [
    {
      cause: "the decision goes",
      reason: "notAdopted",
      change: withdrawn,
    },
    {
      cause: "the digest changes",
      reason: "definition",
      change: redefined,
    },
  ];

  test.each(decisionChanges)(
    "names $reason when $cause after the reservation and starts once it is back",
    /** The same command sends the stored operation under the same approval. */
    async function nameChangedDecision({ change, reason }) {
      const observed = await startAcrossReservation(change);

      expectStoredThenStarted(observed, reason);
    },
  );

  /** Start once with a sound approval and give everything that a later step needs. */
  async function startedWorld(form: CiForm = "github") {
    const world = await openWorld(form);

    const request = startRequest(world);

    const authority = await approve(world, request);

    const receipt = await receiptOf(world, request, authority);

    return {
      world,
      request,
      authority,
      receipt,
    };
  }

  const branchCases = [
    {
      branch: "moves before the start",
      to: moved,
      gate: "mismatch",
    },
    {
      branch: "stays",
      to: ciRevisions.main,
      gate: "eligible",
    },
  ];

  test.each(inEveryForm(branchCases))(
    "gates a successful run as $gate when the branch $branch on the $form host",
    /** The branch moves after the last read. */
    async function gateMovedBranch({ form, to, gate }) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      /** Put the branch at the commit of the case. */
      function push() {
        world.ci.forge.moveBranch("main", to);
      }

      world.ci.forge.onLaunch(push);

      expectFields(await receiptOf(world, request, authority), {
        result: "published",
        hostRun: {
          revision: to,
        },
      });

      world.ci.forge.setRun("51600000001", {
        phase: "completed",
        conclusion: "success",
      });

      expectFields(await read(world, authority), {
        success: {
          operations: [
            {
              gate,
            },
          ],
        },
      });
    },
  );

  const lostAnswers = [
    {
      mode: "lose",
    },
    {
      mode: "garble",
    },
    {
      mode: "drop",
    },
  ] as const;

  test.each(inEveryForm(lostAnswers))(
    "keeps a start with the answer $mode uncertain for good on the $form host",
    /** Repeat the command and read the run, also after a restart. */
    async function keepUncertain({ form, mode }) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      world.ci.forge.control(mode);

      const uncertain = {
        result: "uncertain",
        hostRun: null,
      };

      expectFields(await receiptOf(world, request, authority), uncertain);

      world.ci.forge.control("answer");

      expectFields(await receiptOf(world, request, authority), uncertain);

      await reconnect();

      expectFields(await receiptOf(world, request, authority), uncertain);

      const requests = world.ci.forge.requests().length;

      expectFields(await read(world, authority), {
        success: {
          operations: [
            {
              run: null,
              gate: "inconclusive",
            },
          ],
        },
      });

      expectEqual(world.ci.forge.requests().length, requests);

      expectEqual(world.ci.forge.launches().length, 1);
    },
  );

  /** Change the host together with the decision, and give the decision that replaces it. */
  type LateChange = (world: World, decision: Decision) => Decision;

  /** Start while the list of decisions changes as the host answers the first read. */
  async function startAcrossChange(form: CiForm, change: LateChange) {
    const world = await openWorld(form);

    const request = startRequest(world);

    const authority = await approve(world, request);

    const decision = world.ci.decision(projectId);

    const decisions = [decision];

    let changed = false;

    const fetch = new Proxy(world.ci.host.fetch, {
      /** Replace the decision once, before the first read is sent. */
      apply(target, self, parameters: Parameters<typeof globalThis.fetch>) {
        if (!changed) {
          changed = true;

          decisions.splice(0, 1, change(world, decision));
        }

        return Reflect.apply(target, self, parameters);
      },
    });

    /** Serve the only definition of the host under each path. */
    function definition(...asked: Parameters<World["ci"]["provider"]["definition"]>) {
      const [api, path, , revision] = asked;

      const file = ".github/workflows/inert.yml";

      return world.ci.provider.definition(api, path, file, revision);
    }

    const providers = new Map([
      [
        world.destination.binding.adapter,
        {
          ...world.ci.provider,
          definition,
        },
      ],
    ]);

    const receipt = await receiptOf(world, request, authority, {
      decisions,
      providers,
      host: {
        ...world.ci.host,
        fetch,
      },
    });

    return {
      world,
      receipt,
    };
  }

  /** Record another definition and put it at the approved commit. */
  function withOtherDigest({ ci }: World, decision: Decision): Decision {
    const text = `${ciDefinition}# changed\n`;

    ci.forge.define(ciRevisions.main, text);

    return {
      ...decision,
      workflow: {
        ...decision.workflow,
        digest: sha256(text),
      },
    };
  }

  /** Record another path and show the workflow at it. */
  function withOtherPath({ ci }: World, decision: Decision): Decision {
    const path = ".github/workflows/other.yml";

    ci.forge.changeWorkflow({
      path,
    });

    return {
      ...decision,
      workflow: {
        ...decision.workflow,
        path,
      },
    };
  }

  /** Record the same decision again. */
  function withEqualCopy(_world: World, decision: Decision): Decision {
    return {
      ...decision,
      workflow: {
        ...decision.workflow,
      },
    };
  }

  const lateChanges = [
    {
      part: "digest",
      change: withOtherDigest,
    },
    {
      part: "path",
      change: withOtherPath,
    },
  ];

  test.each(inEveryForm(lateChanges))(
    "refuses a start whose decision gets another $part during a read on the $form host",
    /** The host follows the new decision, but the approval names the earlier one. */
    async function refuseLateChange({ form, change }) {
      const { world, receipt } = await startAcrossChange(form, change);

      expectFields(receipt, {
        result: "refused",
        reason: "definition",
        hostRun: null,
      });

      expectEqual(world.ci.forge.launches(), []);
    },
  );

  /** Require one started run at the host and a published receipt without a reason. */
  function expectStartedOnce(launches: readonly unknown[], receipt: unknown) {
    expectFields(receipt, {
      result: "published",
      reason: null,
    });

    expectEqual(launches.length, 1);
  }

  test.each(forms)(
    "starts once on the %s host when an equal decision replaces the recorded one",
    /** The replacement happens at the same moment as a changed one. */
    async function startWithEqualCopy(form) {
      const { world, receipt } = await startAcrossChange(form, withEqualCopy);

      expectStartedOnce(world.ci.forge.launches(), receipt);
    },
  );

  /** Approve a start whose recorded decision changes in a step of the store. */
  async function approveChangingStart(form: CiForm, change: DecisionChange) {
    const world = await openWorld(form);

    const request = startRequest(world);

    const authority = await approve(world, request);

    const decision = world.ci.decision(projectId);

    const decisions = [decision];

    /** Put the decisions of the case in place of the recorded one. */
    function applyChange() {
      replaceDecisions(decisions, change(decision));
    }

    /** Start with this step in place of the one of the real store. */
    function startWith(step: Partial<CiServices["store"]>) {
      return receiptOf(world, request, authority, {
        decisions,
        store: {
          ...hostOperationStore,
          ...step,
        },
      });
    }

    return {
      world,
      authority,
      applyChange,
      startWith,
    };
  }

  /** Repeat each row of a table for both moments of the last check. */
  function atBothMoments<Row>(rows: readonly Row[]) {
    /** Add each moment to one row. */
    function repeatRow(row: Row) {
      /** Add one moment. */
      function addMoment(moment: LastCheckMoment) {
        return {
          ...row,
          ...moment,
        };
      }

      return lastCheckMoments.map(addMoment);
    }

    return rows.flatMap(repeatRow);
  }

  /** Start while the decisions change around the last check, after every read of the host. */
  async function startWithDecisionChangedInLastCheck(
    form: CiForm,
    change: DecisionChange,
    joinWithCheck: LastCheckMoment["joinWithCheck"],
  ) {
    const { world, authority, applyChange, startWith } = await approveChangingStart(form, change);

    const { store, countChecks } = countingStore(joinWithCheck, applyChange, authority);

    const receipt = await startWith(store);

    return {
      world,
      receipt,
      checks: countChecks(),
    };
  }

  /** Record the same decision again. */
  function recordedAgain(decision: Decision): readonly Decision[] {
    return [
      {
        ...decision,
        workflow: {
          ...decision.workflow,
        },
      },
    ];
  }

  /** Require a refused start that sent nothing and left a stored operation without a run. */
  function expectUnsentStoredStart(
    launches: readonly unknown[],
    receipt: unknown,
    rows: unknown,
    reason: string,
  ) {
    expectUnsentRefusal(launches, receipt, rows, reason);

    expectFields(receipt, {
      hostRun: null,
      stored: true,
    });
  }

  test.each(inEveryForm(atBothMoments(decisionChanges)))(
    "sends nothing and names $reason when $cause $moment on the $form host",
    /** The operation is marked already, so the receipt says that it is stored. */
    async function nameDecisionChange({ form, reason, change, joinWithCheck }) {
      const { world, receipt, checks } = await startWithDecisionChangedInLastCheck(
        form,
        change,
        joinWithCheck,
      );

      const rows = await rowsOf("tessera_host_operations");

      expectEqual(checks, 1);

      expectUnsentStoredStart(world.ci.forge.launches(), receipt, rows, reason);
    },
  );

  test.each(inEveryForm(decisionChanges))(
    "sends nothing and names $reason when $cause right after the mark on the $form host",
    /** The route is judged again before the sender starts, which leaves the operation stored. */
    async function nameChangeAfterMark({ form, reason, change }) {
      const { world, applyChange, startWith } = await approveChangingStart(form, change);

      const receipt = await startWith(storeAfterMark(Effect.sync(applyChange)));

      const rows = await rowsOf("tessera_host_operations");

      expectUnsentStoredStart(world.ci.forge.launches(), receipt, rows, reason);
    },
  );

  test.each(inEveryForm(lastCheckMoments))(
    "starts once on the $form host when an equal decision arrives $moment",
    /** The replacement happens at the same moment as a changed one. */
    async function startAcrossEqualCopy({ form, joinWithCheck }) {
      const { world, receipt, checks } = await startWithDecisionChangedInLastCheck(
        form,
        recordedAgain,
        joinWithCheck,
      );

      expectEqual(checks, 1);

      expectStartedOnce(world.ci.forge.launches(), receipt);
    },
  );

  /** Start on a test clock with this check in place of the last one. */
  async function startWithReplacedLastCheck(form: CiForm, check: LastCheck) {
    const world = await openWorld(form);

    const request = startRequest(world);

    const authority = await approve(world, request);

    const call = startCi(
      request,
      authority,
      servicesFor(world, authority, {
        store: storeCheckedBy(check, authority),
      }),
    );

    const answer = Effect.provide(Effect.result(call), TestClock.layer());

    return {
      world,
      receipt: Result.getOrThrow(await database().runPromise(answer)),
    };
  }

  /** Revoke the approval, run the real check and let 30 seconds pass before its answer. */
  function revokedSlowCheck(confirm: ConfirmStep, authority: OwnerAuthority): ConfirmStep {
    const delay = confirmThenWait("30 seconds");

    return delay(revokedCheck(confirm, authority));
  }

  const startFailedChecks = [
    {
      cause: "the approval is revoked and 30 seconds pass",
      check: revokedSlowCheck,
      expected: {
        reason: "forbidden",
      },
    },
    ...failedChecks,
  ];

  /** Require a refused start that sent nothing and whose receipt does not report it as stored. */
  function expectUnsentStartWithoutStoredFlag(
    launches: readonly unknown[],
    receipt: unknown,
    rows: unknown,
    reason: string,
  ) {
    expectUnsentRefusal(launches, receipt, rows, reason);

    expect(receipt).not.toHaveProperty("stored");
  }

  test.each(inEveryForm(startFailedChecks))(
    "names $expected.reason when $cause in the last check on the $form host",
    /** Only a check that denied the authority says "forbidden". */
    async function nameFailedCheck({ form, check, expected }) {
      const { world, receipt } = await startWithReplacedLastCheck(form, check);

      const rows = await rowsOf("tessera_host_operations");

      expectUnsentStartWithoutStoredFlag(world.ci.forge.launches(), receipt, rows, expected.reason);
    },
  );

  test.each(forms)(
    "starts once on the %s host when the last check takes 29 seconds",
    /** The control of the slow check. */
    async function startAfterSlowCheck(form) {
      const { world, receipt } = await startWithReplacedLastCheck(
        form,
        confirmThenWait("29 seconds"),
      );

      expectStartedOnce(world.ci.forge.launches(), receipt);
    },
  );

  /** Require one published start whose approval was asked behind the last access facts. */
  function expectStartCheckedLast(
    launches: readonly unknown[],
    receipt: unknown,
    seen: Parameters<typeof expectCheckedLast>[0],
  ) {
    expectFields(receipt, {
      result: "published",
    });

    expectEqual(launches.length, 1);

    expectCheckedLast(seen);
  }

  test.each(forms)(
    "asks for the approval of a start on the %s host behind the last access facts",
    /** A check that runs before the request that writes has a read of the facts behind it. */
    async function checkStartLast(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      const { caller: readerOf } = ownerServices(world.facts, authority);

      /** Count the starts that have arrived. */
      function countWrites() {
        return world.ci.forge.launches().length;
      }

      const { store, caller, seen } = watchLastCheck(readerOf, authority, countWrites);

      const receipt = await receiptOf(world, request, authority, {
        store,
        caller,
      });

      const observedCheck = seen();

      expectStartCheckedLast(world.ci.forge.launches(), receipt, observedCheck);
    },
  );

  /** Take the read access to the repository away. */
  function endRead({ facts }: World) {
    facts.readable.delete(ciSite.alias);
  }

  /** Detect the second reservation, with which the look for a lost start begins. */
  function watchLook({ ci }: World) {
    let looking = false;

    /** Note whether a start has arrived at the host already, then reserve. */
    function reserveOperation(...asked: Parameters<CiServices["store"]["reserveOperation"]>) {
      looking = ci.forge.launches().length > 0;

      return hostOperationStore.reserveOperation(...asked);
    }

    /** Report whether the call looks for the effect now. */
    function isLooking() {
      return looking;
    }

    const store: CiServices["store"] = {
      ...hostOperationStore,
      reserveOperation,
    };

    return {
      store,
      isLooking,
    };
  }

  /** Run a step when the look asks for the facts of its confirmation. */
  function lookingCaller(
    world: World,
    authority: OwnerAuthority,
    isLooking: () => boolean,
    step: () => void,
  ): CiServices["caller"] {
    const { caller } = ownerServices(world.facts, authority);

    /** Run the step only for the look. */
    function stepInLook() {
      if (isLooking()) {
        step();
      }
    }

    /** Put the step before the facts of one saved repository. */
    function beforeFacts() {
      return Effect.sync(stepInLook);
    }

    return callerSteppingBeforeFacts(caller, beforeFacts);
  }

  /** Answer every request of the look with an outage, after a step of the test. */
  function failingHost(
    { ci }: World,
    isLooking: () => boolean,
    step: () => void,
  ): CiServices["host"] {
    const fetch = new Proxy(ci.host.fetch, {
      /** Send every request from before the look. */
      apply(target, self, parameters: Parameters<typeof globalThis.fetch>) {
        if (!isLooking()) {
          return Reflect.apply(target, self, parameters);
        }

        step();

        const unavailable = new Response(null, {
          status: 502,
        });

        return Promise.resolve(unavailable);
      },
    });

    return {
      ...ci.host,
      fetch,
    };
  }

  /** Lose the answer to a start and return the approval that the start used. */
  async function lostStart(world: World) {
    const request = startRequest(world);

    const authority = await approve(world, request);

    world.ci.forge.control("drop");

    return {
      request,
      authority,
    };
  }

  /** Read every denial in the audit trail. */
  async function denials() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select event, reason from tessera_audit where result = 'denied'`,
    );
  }

  /** Require the refusal of a look whose caller may no longer read, and an open operation. */
  async function expectForbiddenLook(world: World, answer: Awaited<ReturnType<typeof start>>) {
    expectFields(answer, {
      failure: {
        _tag: "HostDenied",
        reason: "forbidden",
      },
    });

    expectEqual(await denials(), [
      {
        event: "result",
        reason: "forbidden",
      },
    ]);

    expectFields(await rowsOf("tessera_host_operations"), [
      {
        state: "dispatched",
        receipt: null,
      },
    ]);

    expectEqual(world.ci.forge.launches().length, 1);
  }

  test.each(forms)(
    "forbids a lost start on the %s host when access ends in a denied confirmation",
    /** The confirmation of the look fails because the grant is gone. */
    async function forbidDeniedLook(form) {
      const world = await openWorld(form);

      const { request, authority } = await lostStart(world);

      const { store, isLooking } = watchLook(world);

      /** End the read access. */
      function loseAccess() {
        endRead(world);
      }

      const answer = await start(world, request, authority, {
        store,
        caller: lookingCaller(world, authority, isLooking, loseAccess),
      });

      await expectForbiddenLook(world, answer);
    },
  );

  test.each(forms)(
    "forbids a lost start on the %s host when read access ends as the host fails",
    /** The host fails the confirmation of the look. */
    async function forbidFailedLook(form) {
      const world = await openWorld(form);

      const { request, authority } = await lostStart(world);

      const { store, isLooking } = watchLook(world);

      /** End the read access. */
      function loseAccess() {
        endRead(world);
      }

      const answer = await start(world, request, authority, {
        store,
        host: failingHost(world, isLooking, loseAccess),
      });

      await expectForbiddenLook(world, answer);
    },
  );

  test.each(forms)(
    "keeps a lost start uncertain on the %s host when the look meets a host failure",
    /** The access stays, so the failure of the look changes nothing. */
    async function keepOpenAfterFailure(form) {
      const world = await openWorld(form);

      const { request, authority } = await lostStart(world);

      const { store, isLooking } = watchLook(world);

      /** Keep the access. */
      function keepAccess() {}

      const answer = await start(world, request, authority, {
        store,
        host: failingHost(world, isLooking, keepAccess),
      });

      expectFields(answer, {
        success: {
          result: "uncertain",
          hostRun: null,
        },
      });

      expectEqual(world.ci.forge.launches().length, 1);
    },
  );

  /** Start a second request with its own approval and require that it is published. */
  async function expectPublishedStart(world: World) {
    const kept = startRequest(world, {
      requestId: "REQUEST-kept",
    });

    expectFields(await receiptOf(world, kept, await approve(world, kept)), {
      result: "published",
      reason: null,
    });
  }

  test.each(forms)(
    "reports a rejected start as refused on the %s host",
    /** The host answers with a validation error. The unchanged answer is the control. */
    async function refuseRejected(form) {
      const world = await openWorld(form);

      world.ci.forge.control("reject");

      const request = startRequest(world);

      expectFields(await receiptOf(world, request, await approve(world, request)), {
        result: "refused",
        reason: "rejected",
        hostRun: null,
      });

      expectEqual(world.ci.forge.launches().length, 1);

      world.ci.forge.control("answer");

      await expectPublishedStart(world);
    },
  );

  /** Describe a launch whose run is not the approved one. */
  type ForeignRun = {
    /** Name what differs, in the title. */
    readonly other: string;

    /** Replace these fields of the run. */
    readonly changes: Parameters<World["ci"]["forge"]["distort"]>[0];
  };

  const foreignRuns: readonly ForeignRun[] = [
    {
      other: "workflow",
      changes: {
        workflowId: "466375731",
      },
    },
    {
      other: "repository",
      changes: {
        repositoryId: "999",
      },
    },
  ];

  test.each(inEveryForm(foreignRuns))(
    "does not take a run of another $other as the effect on the $form host",
    /** The answer names a run that was not approved. An unchanged run is the control. */
    async function refuseForeignRun({ form, changes }) {
      const world = await openWorld(form);

      world.ci.forge.distort(changes);

      const request = startRequest(world);

      expectFields(await receiptOf(world, request, await approve(world, request)), {
        result: "uncertain",
        hostRun: null,
      });

      world.ci.forge.distort({});

      await expectPublishedStart(world);
    },
  );

  test.each(forms)(
    "never takes a run with the same title and inputs for an uncertain start on the %s host",
    /** The only run at the host belongs to the second request. */
    async function keepUncertainBesideTwin(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      world.ci.forge.control("drop");

      expectFields(await receiptOf(world, request, authority), {
        result: "uncertain",
      });

      world.ci.forge.control("answer");

      const twin = startRequest(world, {
        requestId: "REQUEST-twin",
      });

      const twinAuthority = await approve(world, twin);

      expectFields(await receiptOf(world, twin, twinAuthority), {
        result: "published",
      });

      world.ci.forge.setRun("51600000001", {
        phase: "completed",
        conclusion: "success",
      });

      expectFields(await receiptOf(world, request, authority), {
        result: "uncertain",
        hostRun: null,
      });

      expectFields(await read(world, authority), {
        success: {
          operations: [
            {
              operationId: authority.grant,
              run: null,
              gate: "inconclusive",
            },
            {
              operationId: twinAuthority.grant,
              run: {
                id: "51600000001",
              },
              gate: "eligible",
            },
          ],
        },
      });

      expectEqual(world.ci.forge.launches().length, 2);
    },
  );

  /** Take the right to write away. */
  function endWrite({ facts }: World) {
    facts.role = "reviewer";
  }

  test.each(forms)(
    "starts nothing on the %s host for a reviewer who holds an approved start",
    /** The right to write ends before the call. An implementer's start is the control. */
    async function refuseReviewer(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      endWrite(world);

      expectFields(await start(world, request, authority), {
        failure: {
          _tag: "HostDenied",
        },
      });

      expectEqual(world.ci.forge.launches(), []);

      world.facts.role = "implementer";

      await expectPublishedStart(world);
    },
  );

  test.each(forms)(
    "starts nothing on the %s host once the right to write ends inside the last read",
    /** The start after the right returns is the control. */
    async function refuseEndedRight(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      /** End the right once the branch was read. */
      function tip(...asked: Parameters<World["ci"]["provider"]["tip"]>) {
        /** Take the right away. */
        function end() {
          return Effect.sync(
            /** Change the role. */
            function change() {
              endWrite(world);
            },
          );
        }

        return Effect.tap(world.ci.provider.tip(...asked), end);
      }

      const providers = new Map([
        [
          world.destination.binding.adapter,
          {
            ...world.ci.provider,
            tip,
          },
        ],
      ]);

      const receipt = await receiptOf(world, request, authority, {
        providers,
      });

      expectFields(receipt, {
        result: "refused",
        reason: "forbidden",
      });

      expectEqual(world.ci.forge.launches(), []);

      world.facts.role = "implementer";

      await expectPublishedStart(world);
    },
  );

  test.each(forms)(
    "keeps the run ID on the %s host when the right ends after the start",
    /** The right ends while the host carries out the start. */
    async function keepRunId(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      /** End the right. */
      function end() {
        endWrite(world);
      }

      world.ci.forge.onLaunch(end);

      const receipt = await receiptOf(world, request, authority);

      expectFields(receipt, {
        hostRun: {
          id: "51600000001",
          attempt: 1,
        },
      });
    },
  );

  /** Run one start for a caller that can end it, and report how it ended. */
  function startFor(
    controller: AbortController,
    world: World,
    request: Request,
    authority: OwnerAuthority,
    changes: Partial<CiServices> = {},
  ) {
    const call = startCi(request, authority, servicesFor(world, authority, changes));

    return database().runPromiseExit(call, {
      signal: controller.signal,
    });
  }

  /** Require that the call ended because its caller ended it. */
  function expectEndedByCaller(ended: Awaited<ReturnType<typeof startFor>>) {
    expectEqual(Exit.hasInterrupts(ended), true);
  }

  /** Describe the column of one operation that names its accepted effect. */
  type KeptRow = {
    /** Identify the effect of the accepted answer, or nothing. */
    readonly accepted_effect_id: string | null;
  };

  /** Read the ID that one row keeps from an accepted answer. */
  function keptIdOf({ accepted_effect_id }: KeptRow) {
    return accepted_effect_id;
  }

  /** Read the ID that each operation keeps from an accepted answer. */
  async function keptIds() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    const rows = await database().runPromise(
      sql<KeptRow>`select accepted_effect_id from tessera_host_operations`,
    );

    return rows.map(keptIdOf);
  }

  /** Name the ID of the first run with its attempt, as an operation keeps it. */
  const keptRunId = "51600000001/1";

  /** Require the ID of the started run in the only operation. */
  async function expectKeptId() {
    const kept = await keptIds();

    expectEqual(kept, [keptRunId]);
  }

  /**
   * Note the open operation, complete its run at the host, read the run and repeat the command.
   * @returns What each of these steps saw.
   */
  async function completeReadAndRepeat(world: World, request: Request, authority: OwnerAuthority) {
    const stored = await rowsOf("tessera_host_operations");

    const kept = await keptIds();

    world.ci.forge.setRun("51600000001", {
      phase: "completed",
      conclusion: "success",
    });

    const shown = await read(world, authority);

    const repeated = await receiptOf(world, request, authority);

    return {
      stored,
      kept,
      shown,
      repeated,
      launches: world.ci.forge.launches(),
    };
  }

  /**
   * Require an open operation that shows its run with the gate of the approved commit, and that a
   * repeated command settles nothing and sends nothing.
   */
  function expectKeptRun({
    stored,
    kept,
    shown,
    repeated,
    launches,
  }: Awaited<ReturnType<typeof completeReadAndRepeat>>) {
    expectFields(stored, [
      {
        state: "dispatched",
        receipt: null,
      },
    ]);

    expectEqual(kept, [keptRunId]);

    expectFields(shown, {
      success: {
        operations: [
          {
            state: "dispatched",
            run: {
              id: "51600000001",
              attempt: 1,
              revision: ciRevisions.main,
            },
            gate: "eligible",
          },
        ],
      },
    });

    expectFields(repeated, {
      result: "uncertain",
      hostRun: null,
    });

    expectEqual(launches.length, 1);
  }

  test.each(forms)(
    "keeps the run ID on the %s host when the caller ends while the run is read",
    /** The host holds the read of the run until the caller has ended. */
    async function keepIdOfEndedRead(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      const held = world.ci.forge.holdRuns();

      onTestFinished(held.release);

      const controller = new AbortController();

      const ending = startFor(controller, world, request, authority);

      // A call that ends without a read would otherwise leave the test waiting.
      await Promise.race([held.arrived, ending]);

      controller.abort();

      const ended = await ending;

      expectEndedByCaller(ended);

      // The host still holds its read, so only the accepted answer can have named the run.
      await expectKeptId();

      held.release();

      const seen = await completeReadAndRepeat(world, request, authority);

      expectKeptRun(seen);
    },
  );

  test.each(forms)(
    "keeps the run ID on the %s host when the caller ends while the ID is stored",
    /** The caller ends at the start of the step that stores the ID. */
    async function keepIdOfEndedSave(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      const controller = new AbortController();

      /** End the caller, then run the real step. */
      function keepAccepted(...asked: Parameters<CiServices["store"]["keepAccepted"]>) {
        /** End the caller. */
        function end() {
          controller.abort();
        }

        return Effect.andThen(Effect.sync(end), hostOperationStore.keepAccepted(...asked));
      }

      const ended = await startFor(controller, world, request, authority, {
        store: {
          ...hostOperationStore,
          keepAccepted,
        },
      });

      expectEndedByCaller(ended);

      // The work with the credential has a runtime of its own, so the caller can end before the save.
      await vi.waitFor(expectKeptId, {
        timeout: 10_000,
      });

      const seen = await completeReadAndRepeat(world, request, authority);

      expectKeptRun(seen);
    },
  );

  /** Describe what remains of a start whose ID could not be stored. */
  type UnsavedStart = {
    /** List the IDs that the store was asked to keep. */
    readonly asked: readonly string[];

    /** Supply the receipt of the start. */
    readonly receipt: unknown;

    /** Supply the stored operations. */
    readonly rows: unknown;

    /** List the starts that reached the host. */
    readonly launches: readonly unknown[];
  };

  /** Require one attempt to keep the ID, and a published run that was started once and observed. */
  function expectSettledStart({ asked, receipt, rows, launches }: UnsavedStart) {
    expectEqual(asked, [keptRunId]);

    expectFields(receipt, {
      result: "published",
      reason: null,
      hostRun: {
        id: "51600000001",
        attempt: 1,
        revision: ciRevisions.main,
      },
    });

    expectFields(rows, [
      {
        state: "observed",
      },
    ]);

    expectEqual(launches.length, 1);
  }

  test.each(forms)(
    "settles a start on the %s host whose ID could not be stored",
    /** The step that stores the ID meets a database failure. */
    async function settleWithoutSavedId(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      const asked: string[] = [];

      /** Note the ID, then fail as the database does. */
      function keepAccepted(...[, effectId]: Parameters<CiServices["store"]["keepAccepted"]>) {
        asked.push(effectId);

        return Effect.asVoid(failingStatement());
      }

      const receipt = await receiptOf(world, request, authority, {
        store: {
          ...hostOperationStore,
          keepAccepted,
        },
      });

      const rows = await rowsOf("tessera_host_operations");

      expectSettledStart({
        asked,
        receipt,
        rows,
        launches: world.ci.forge.launches(),
      });
    },
  );

  const unprovenAnswers = [
    ...lostAnswers,
    {
      mode: "reject",
    },
  ] as const;

  /** Require one start at the host and an operation that keeps no run ID. */
  function expectNoKeptId(kept: readonly unknown[], launches: readonly unknown[]) {
    expectEqual(kept, [null]);

    expectEqual(launches.length, 1);
  }

  test.each(inEveryForm(unprovenAnswers))(
    "keeps no run ID after the answer $mode on the $form host",
    /** No answer names an accepted run. */
    async function keepNoId({ form, mode }) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      world.ci.forge.control(mode);

      await receiptOf(world, request, authority);

      const kept = await keptIds();

      expectNoKeptId(kept, world.ci.forge.launches());
    },
  );

  /** Describe what remains of a start whose accepted answer names a run that was not approved. */
  type ForeignStart = {
    /** Supply the receipt of the start. */
    readonly receipt: unknown;

    /** List the IDs that the operations keep. */
    readonly kept: readonly unknown[];

    /** Supply the answer of the read. */
    readonly shown: unknown;

    /** List the starts that reached the host. */
    readonly launches: readonly unknown[];
  };

  /** Require an uncertain start that keeps the run ID, shows a mismatch and sent once. */
  function expectForeignRunShown({ receipt, kept, shown, launches }: ForeignStart) {
    expectFields(receipt, {
      result: "uncertain",
      hostRun: null,
    });

    expectEqual(kept, [keptRunId]);

    expectFields(shown, {
      success: {
        operations: [
          {
            state: "dispatched",
            run: {
              id: "51600000001",
            },
            gate: "mismatch",
          },
        ],
      },
    });

    expectEqual(launches.length, 1);
  }

  test.each(inEveryForm(foreignRuns))(
    "shows a run of another $other as a mismatch on the $form host",
    /** The accepted answer names the run, and the host then shows one that was not approved. */
    async function showForeignRun({ form, changes }) {
      const world = await openWorld(form);

      world.ci.forge.distort(changes);

      const request = startRequest(world);

      const authority = await approve(world, request);

      const receipt = await receiptOf(world, request, authority);

      const kept = await keptIds();

      const shown = await read(world, authority);

      expectForeignRunShown({
        receipt,
        kept,
        shown,
        launches: world.ci.forge.launches(),
      });
    },
  );

  /** Say how a start process ended, together with its diagnostics. */
  function startExit([code, signal]: readonly unknown[], stderr: string) {
    return {
      code,
      signal,
      stderr,
    };
  }

  /** Copy what a start process needs to know about one server. */
  function serverFacts({ origin, apiRoot, repositoryId, principalId }: LoopbackServer) {
    return {
      origin,
      apiRoot,
      repositoryId,
      principalId,
    };
  }

  /**
   * Build the order of one approved start for a process of its own. The start program supports only
   * GitHub.
   */
  function orderOf(world: World, request: Request, authority: OwnerAuthority) {
    const { first, second } = world.servers;

    return {
      hosts: {
        first: serverFacts(first),
        second: serverFacts(second),
      },
      request,
      authority,
      decision: world.ci.decision(projectId),
    };
  }

  /** Run the start program with its order on stdin. The process ends with the test at the latest. */
  function spawnStart(order: ReturnType<typeof orderOf>) {
    const child = spawn(process.execPath, [...launchArguments, startProgram], {
      env: {
        TESSERA_START_DATABASE: Redacted.value(connection()),

        // Without a home Bun would look for compiled code in the directory of the caller.
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 15000,
    });

    let output = "";

    /** Collect the output in the order of its arrival. */
    function keepOutput(chunk: string) {
      output += chunk;
    }

    child.stdout.setEncoding("utf8").on("data", keepOutput);

    const closed = childExit(child, startExit);

    /** End the process and wait until its streams are closed. */
    function stop() {
      return Effect.runPromise(stopChild(child, closed));
    }

    onTestFinished(stop);

    child.stdin.end(JSON.stringify(order));

    return {
      child,
      closed,

      /** Read what the process printed so far. */
      printed: () => output,
    };
  }

  /** Require a process that ended well and printed the receipt of the only start. */
  function expectStartedProcess(exit: unknown, printed: string, launches: readonly unknown[]) {
    expectFields(exit, {
      code: 0,
    });

    // The exit is required first, so that a failed process shows its diagnostics.
    expectStartedOnce(launches, JSON.parse(printed));
  }

  test(
    "publishes a start that runs in a process of its own",
    /** The control of the stopped process. The host holds nothing. */
    async function startInProcess() {
      const world = await openWorld();

      const request = startRequest(world);

      const authority = await approve(world, request);

      const started = spawnStart(orderOf(world, request, authority));

      const exit = await started.closed;

      const printed = started.printed();

      expectStartedProcess(exit, printed, world.ci.forge.launches());
    },
    30000,
  );

  test(
    "keeps the run ID when the process stops while the run is read",
    /** The process is killed while the host holds its read of the run. */
    async function keepIdOfStoppedProcess() {
      const world = await openWorld();

      const request = startRequest(world);

      const authority = await approve(world, request);

      const held = world.ci.forge.holdRuns();

      onTestFinished(held.release);

      const started = spawnStart(orderOf(world, request, authority));

      // A process that ends without a read would otherwise leave the test waiting.
      await Promise.race([held.arrived, started.closed]);

      started.child.kill("SIGKILL");

      const exit = await started.closed;

      expectFields(exit, {
        signal: "SIGKILL",
      });

      held.release();

      await reconnect();

      const seen = await completeReadAndRepeat(world, request, authority);

      expectKeptRun(seen);
    },
    30000,
  );

  test.each(forms)(
    "keeps the run ID without a commit when the first read of the run fails on the %s host",
    /** A later read shows the commit. */
    async function keepIdWithoutCommit(form) {
      const world = await openWorld(form);

      const request = startRequest(world);

      const authority = await approve(world, request);

      /** Fail the read as an unavailable host does. */
      function run() {
        return Effect.fail(
          new RepositoryFailure({
            instance: firstSite.instance,
            reason: "Unavailable",
          }),
        );
      }

      const providers = new Map([
        [
          world.destination.binding.adapter,
          {
            ...world.ci.provider,
            run,
          },
        ],
      ]);

      const receipt = await receiptOf(world, request, authority, {
        providers,
      });

      const shown = await read(world, authority);

      expectFields(receipt, {
        result: "published",
        hostRun: {
          id: "51600000001",
          attempt: 1,
          revision: null,
        },
      });

      expectFields(shown, {
        success: {
          operations: [
            {
              run: {
                revision: ciRevisions.main,
              },
            },
          ],
        },
      });
    },
  );

  /** Consume an approval of a repository write whose other terms are those of the start. */
  async function approveAsWrite(world: World, request: Request): Promise<OwnerAuthority> {
    const { intent } = Result.getOrThrow(ciPlan(request, planServices(world)));

    const { scope } = Effect.runSync(
      decodeApproval({
        event: "request",
        scope: {
          projectId: intent.projectId,
          requestId: intent.requestId,
          approvalId: "APPROVAL-write",
          actorId: intent.actorId,
          approverId: "ACTOR-lead",
          action: "repository.write",
          stageId: "STAGE-publish",
          environment: "preview",
          target: intent.destination.alias,
          candidate: intent.candidate,
          policy: "policy-1",
          inputDigest: hostInputDigest(intent),
          expiresAt: Date.UTC(2099, 0, 1),
        },
      }),
    );

    /** Decide one event of the approval. */
    function decide(
      event:
        /** Ask for the approval. */
        | "request"
        /** Accept the request. */
        | "approve",
    ) {
      const role = event === "approve" ? "approver" : "operator";

      return database().runPromise(
        decideApproval(
          {
            event,
            scope,
          },
          Effect.succeed(approvalFacts(scope, role)),
        ),
      );
    }

    await decide("request");

    const { operationId } = await decide("approve");

    if (operationId === undefined) {
      throw Error("The approval was not consumed");
    }

    return {
      scope,
      grant: operationId,
    };
  }

  test(
    "starts nothing with an approval of a repository write",
    /** An approval of the start is the control. */
    async function refuseWriteApproval() {
      const world = await openWorld();

      const request = startRequest(world);

      expectFields(await start(world, request, await approveAsWrite(world, request)), {
        failure: {
          _tag: "HostDenied",
        },
      });

      expectEqual(world.ci.forge.launches(), []);

      const other = startRequest(world, {
        requestId: "REQUEST-other",
      });

      expectFields(await receiptOf(world, other, await approve(world, other)), {
        result: "published",
      });
    },
  );

  test(
    "permits no repository write with an approval of a start",
    /** Only the action differs, because each digest is the one of the compared intent. */
    async function permitStartOnly() {
      const world = await openWorld();

      const request = startRequest(world);

      const intent = intentOf(world, request);

      const { scope } = await approve(world, request);

      const push: HostIntent = {
        ...intent,
        action: "branch.push",
      };

      const pushScope = {
        ...scope,
        inputDigest: hostInputDigest(push),
      };

      expectEqual(approvesIntent(pushScope, push, hostInputDigest(push)), false);

      expectEqual(approvesIntent(scope, intent, hostInputDigest(intent)), true);
    },
  );

  test(
    "lists no repository write of the same run",
    /** Store a write of the run beside a start and read the run. */
    async function listCiOnly() {
      const { world, authority } = await startedWorld();

      const request = startRequest(world, {
        requestId: "REQUEST-push",
      });

      const push: HostIntent = {
        ...intentOf(world, request),
        action: "branch.push",
      };

      const pushed = await approveWrite(database, push);

      const { store, write } = ownerServices(world.facts, pushed);

      const command = {
        intent: push,
        ...pushed,
      };

      await database().runPromise(store.reserveOperation(command, hostInputDigest(push), write));

      expectEqual((await rowsOf("tessera_host_operations")).length, 2);

      expectFields(await read(world, authority), {
        success: {
          operations: [
            {
              operationId: authority.grant,
            },
          ],
        },
      });
    },
  );

  test(
    "keeps the token out of receipts, refusals and rows",
    /** Read a published and a refused start. */
    async function keepTokenSecret() {
      const { world, receipt } = await startedWorld();

      const refused = startRequest(world, {
        requestId: "REQUEST-refused",
        workflowId: "466375731",
      });

      const refusal = await receiptOf(world, refused, await approve(world, refused));

      const rows = [
        await rowsOf("tessera_host_operations"),
        await rowsOf("tessera_audit"),
        await rowsOf("tessera_approvals"),
      ];

      /** Turn the row counters of PostgreSQL into text. */
      function jsonValue(_key: string, value: unknown) {
        return typeof value === "bigint" ? String(value) : value;
      }

      expectWithout(
        JSON.stringify([receipt, refusal, rows], jsonValue),
        syntheticToken(firstSite.instance),
      );
    },
  );

  test(
    "previews the terms and the support list without a record",
    /** Without a decision each action names why it is not available. */
    async function previewTerms() {
      const world = await openWorld();

      const request = startRequest(world);

      const authority = await approve(world, request);

      const intent = intentOf(world, request);

      expectFields(await previewOf(world, request, authority), {
        success: {
          reason: null,
          terms: {
            action: "ci.run",
            target: ciSite.alias,
            candidate: ciRevisions.main,
            inputDigest: hostInputDigest(intent),
          },
        },
      });

      expectEqual(intent.candidate, ciRevisions.main);

      const bare = await previewOf(world, request, authority, {
        decisions: [],
      });

      expectFields(Result.getOrThrow(bare).support, [
        {
          action: "ci.run",
          reason: "notAdopted",
        },
        {
          reason: "attemptUnbound",
        },
        {
          reason: "attemptUnbound",
        },
        {
          reason: "attemptUnbound",
        },
        {
          reason: "attemptUnbound",
        },
      ]);

      expectEqual(await rowsOf("tessera_host_operations"), []);

      const requests = world.ci.forge.requests().length;

      world.facts.readable.delete(ciSite.alias);

      expectFields(await previewOf(world, request, authority), {
        failure: {
          _tag: "AccessDenied",
        },
      });

      expectEqual(world.ci.forge.requests().length, requests);
    },
  );

  test.each([
    {
      form: "github",
      phase: "queued",
      conclusion: null,
      gate: "inconclusive",
    },
    {
      form: "github",
      phase: "running",
      conclusion: null,
      gate: "inconclusive",
    },
    {
      form: "controlled",
      phase: "stopping",
      conclusion: null,
      gate: "inconclusive",
    },
    {
      form: "github",
      phase: "completed",
      conclusion: "success",
      gate: "eligible",
    },
    {
      form: "github",
      phase: "completed",
      conclusion: "failure",
      gate: "failed",
    },
    {
      form: "github",
      phase: "canceled",
      conclusion: null,
      gate: "failed",
    },
  ] as const)(
    "reads the phase $phase with the gate $gate",
    /** Set the state at the host and read it. */
    async function readPhase({ form, phase, conclusion, gate }) {
      const { world, authority } = await startedWorld(form);

      world.ci.forge.setRun("51600000001", {
        phase,
        conclusion,
      });

      expectFields(await read(world, authority), {
        success: {
          operations: [
            {
              action: "ci.run",
              approved: {
                ref: "main",
                revision: ciRevisions.main,
              },
              run: {
                phase,
                conclusion,
              },
              gate,
            },
          ],
        },
      });
    },
  );

  test(
    "never gates a later attempt and lists only its own run",
    /** Another run of Tessera starts as well. */
    async function readOwnAttempt() {
      const { world, authority } = await startedWorld();

      const other = startRequest(world, {
        requestId: "REQUEST-other",
        runId: "RUN-b",
      });

      await receiptOf(world, other, await approve(world, other));

      world.ci.forge.setRun("51600000001", {
        attempt: 2,
        phase: "completed",
        conclusion: "success",
      });

      expectFields(await read(world, authority), {
        success: {
          operations: [
            {
              operationId: authority.grant,
              run: null,
              gate: "inconclusive",
            },
          ],
        },
      });
    },
  );

  test(
    "lets a reviewer read and withholds the run without the read right",
    /** The right also ends between the request and the answer. */
    async function readWithRights() {
      const { world, authority } = await startedWorld();

      const listed = await read(world, authority);

      endWrite(world);

      expectEqual(await read(world, authority), listed);

      /** End the read right once the run was read. */
      function run(...asked: Parameters<World["ci"]["provider"]["run"]>) {
        /** Take the right away. */
        function end() {
          return Effect.sync(
            /** Remove the alias. */
            function removeAlias() {
              world.facts.readable.delete(ciSite.alias);
            },
          );
        }

        return Effect.tap(world.ci.provider.run(...asked), end);
      }

      const providers = new Map([
        [
          world.destination.binding.adapter,
          {
            ...world.ci.provider,
            run,
          },
        ],
      ]);

      const denied = {
        failure: {
          _tag: "AccessDenied",
        },
      };

      const during = await read(world, authority, {
        providers,
      });

      expectFields(during, denied);

      expectWithout(JSON.stringify(during), "51600000001");

      expectFields(await read(world, authority), denied);
    },
  );

  test(
    "leaves the run alone when the reader is interrupted",
    /** The answer of the host never arrives at the caller. */
    async function interruptReader() {
      const { world, authority } = await startedWorld();

      const before = world.ci.forge.runs();

      /** Read the run and then never answer. */
      function run(...asked: Parameters<World["ci"]["provider"]["run"]>) {
        return Effect.andThen(world.ci.provider.run(...asked), Effect.never);
      }

      const providers = new Map([
        [
          world.destination.binding.adapter,
          {
            ...world.ci.provider,
            run,
          },
        ],
      ]);

      const call = readCi(
        readerOf(world),
        servicesFor(world, authority, {
          providers,
        }),
      );

      await database().runPromise(Effect.timeoutOption(call, "500 millis"));

      expectEqual(world.ci.forge.runs(), before);

      expectEqual(world.ci.forge.launches().length, 1);
    },
  );
}

postgresSuite("CI control", testCiControl);
