import { Effect, Redacted, Result, Schedule, Schema as S, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import { CiReceipt, CiStart } from "./api/operations.ts";
import type { HostIntent } from "./core/host-operation.ts";
import { listen, owner, setup, sessionGrant, start } from "./local-api-fixture.ts";
import type { ClientSession } from "./local-api.ts";
import type { CiAccess } from "./local-ci.ts";
import { ciPlan, readCi } from "./orchestration/ci-control.ts";
import {
  approveWrite,
  ownerServices,
  savedBinding,
  type OwnerAuthority,
  type OwnerFacts,
} from "./owner-fixture.ts";
import { AccessDenied } from "./policies/access.ts";
import type { CiDecision, CiSupport, CiTarget } from "./policies/ci-control.ts";
import { hostInputDigest } from "./policies/host-write.ts";
import {
  ciHost,
  ciRevisions,
  ciSite,
  ciWorkflow,
  type CiForm,
} from "./runtime/ci-control-fixture.ts";
import { repositoryServers, routes, syntheticToken } from "./runtime/repository-host-fixture.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { readRunOperations } from "./state/postgres-host-operations.ts";

/** Carry one request for a preview or a start. */
type Payload = typeof CiStart.Type;

/** Decode the identifier of an execution. */
const decodeExecution = S.decodeUnknownSync(CiStart.fields.executionId);

/** Decode the identifier of a project. */
const decodeProject = S.decodeUnknownSync(CiStart.fields.projectId);

/** Decode the identifier of a request. */
const decodeRequest = S.decodeUnknownSync(CiStart.fields.requestId);

/** Ask for the start of the sample workflow at `main`. */
const sound: Payload = {
  projectId: start.projectId,
  runId: start.runId,
  executionId: start.executionId,
  schemaVersion: 1,
  requestId: decodeRequest("REQUEST-ci"),
  repository: ciSite.alias,
  workflowId: ciWorkflow.id,
  target: {
    kind: "branch",
    ref: "main",
    revision: ciRevisions.main,
  },
  inputs: {
    operation: "op-1",
    mode: "pass",
  },
};

/** Name the first run of the fixture host. */
const firstRun = "51600000001";

/** List both wire formats. */
const forms: readonly CiForm[] = ["github", "controlled"];

/** Describe the receipt of a refusal without an operation. */
function refusedWith(reason: string) {
  return {
    action: "ci.run",
    result: "refused",
    reason,
    operationId: null,
    hostRun: null,
  };
}

/** Describe the receipt of the first start of the host. */
function publishedBy({ grant }: OwnerAuthority) {
  return {
    action: "ci.run",
    result: "published",
    reason: null,
    operationId: grant,
    hostRun: {
      id: firstRun,
      attempt: 1,
      revision: ciRevisions.main,
    },
  };
}

/** Deny a write, for reads that need no approval. */
const denyWrite = Effect.fail(
  new AccessDenied({
    reason: "grant",
  }),
);

/** Encode a receipt, carry it as JSON and decode it again. */
function carriedAsJson(receipt: typeof CiReceipt.Type) {
  const encoded = S.encodeUnknownSync(CiReceipt)(receipt);

  return S.decodeUnknownSync(CiReceipt)(JSON.parse(JSON.stringify(encoded)));
}

/** Require every field of the sent receipt, among them the note of the stored operation. */
function expectStoredNoteKept(carried: typeof CiReceipt.Type, sent: typeof CiReceipt.Type) {
  expect(carried).toStrictEqual(sent);
}

test(
  "keeps the note of a stored operation when a receipt travels as JSON",
  /** A client learns from the receipt that the operation is stored. */
  function keepStoredNote() {
    const receipt = {
      action: "ci.run",
      result: "refused",
      reason: "notAdopted",
      operationId: null,
      stored: true,
      hostRun: null,
    } as const;

    const carried = carriedAsJson(receipt);

    expectStoredNoteKept(carried, receipt);
  },
);

/** Build a host with the workflow and the trusted access of a session to it. */
function openCi(form: CiForm, database: DatabaseFixture["database"]) {
  return Effect.gen(
    /** Save the binding and keep one approval for each approved request. */
    function* openAccess() {
      const servers = yield* repositoryServers();

      const ci = ciHost(servers, form);

      const facts: OwnerFacts = {
        role: "implementer",
        readable: new Set([ciSite.alias]),
        project: start.projectId,
      };

      /** Verify the alias at its host. */
      function save() {
        return savedBinding(ci.host, facts, {
          alias: ciSite.alias,
        });
      }

      const destination = yield* Effect.promise(save);

      const providers = new Map([[destination.binding.adapter, ci.provider]]);

      const decisions: CiDecision[] = [ci.decision(start.projectId)];

      const approvals = new Map<string, OwnerAuthority>();

      /** Plan the intent of a start, also while the session has no decision. */
      function planStart({ requestId, runId, workflowId, target, inputs }: Payload): HostIntent {
        const planned = ciPlan(
          {
            projectId: start.projectId,
            actorId: owner.actorId,
            requestId,
            runId,
            destination,
            action: "ci.run",
            workflowId,
            target,
            inputs,
          },
          {
            decisions: [ci.decision(start.projectId)],
            providers,
          },
        );

        return Result.getOrThrow(planned).intent;
      }

      /** Ask for the approval of a start and consume it. */
      function approveStart(payload: Payload) {
        /** Consume the approval and keep it under the request ID. */
        async function approve() {
          const authority = await approveWrite(database, planStart(payload));

          approvals.set(payload.requestId, authority);

          return authority;
        }

        return Effect.promise(approve);
      }

      /** Supply the approval of exactly this request, if the owner gave one. */
      function authority(intent: HostIntent) {
        const approval = approvals.get(intent.requestId);

        if (approval === undefined) {
          return denyWrite;
        }

        const { write } = ownerServices(facts, approval);

        return Effect.succeed({
          scope: approval.scope,
          grant: approval.grant,
          write,
        });
      }

      /** Know only the alias of the sample repository. */
      function binding(alias: string) {
        return alias === ciSite.alias ? destination : undefined;
      }

      // The shared services need an approval only for a write, which is left out here.
      const setupAuthority = yield* approveStart({
        ...sound,
        requestId: decodeRequest("REQUEST-setup"),
      });

      const { store, read, caller } = ownerServices(facts, setupAuthority);

      const services: CiAccess["services"] = {
        store,
        read,
        caller,
        host: ci.host,
        providers,
        decisions,
        operations: readRunOperations,
      };

      const access: CiAccess = {
        binding,
        services,
        authority,
      };

      return {
        servers,
        ci,
        facts,
        decisions,
        access,
        services,
        planStart,
        approveStart,
      };
    },
  );
}

/** Open the host and a listener whose guided run already exists. */
function openScenario(database: DatabaseFixture["database"], form: CiForm = "github") {
  return Effect.gen(
    /** Install the journals, connect the host and start the guided run. */
    function* open() {
      const session = yield* setup;

      const world = yield* openCi(form, database);

      const connected: ClientSession = {
        ...session,
        ci: world.access,
      };

      const api = yield* listen(connected);

      yield* api.start({
        payload: start,
      });

      return {
        ...world,
        session,
        connected,
        api,
      };
    },
  );
}

/** Receive the client of one listener. */
type Api = Effect.Success<ReturnType<typeof listen>>;

/** Read the CI state of the execution that the request names. */
function stateOf(api: Api, { projectId, runId, executionId, repository }: Payload) {
  return api.ciState({
    params: {
      projectId,
      runId,
      executionId,
    },
    query: {
      repository,
    },
  });
}

/** Call all three operations and receive each answer or failure as a value. */
function callAll(api: Api, payload: Payload) {
  return Effect.all({
    ciPreview: Effect.result(
      api.ciPreview({
        payload,
      }),
    ),
    ciStart: Effect.result(
      api.ciStart({
        payload,
      }),
    ),
    ciState: Effect.result(stateOf(api, payload)),
  });
}

/** Read every stored operation with its actor. */
const storedOperations = Effect.gen(
  /** Query the journal of host operations. */
  function* readOperations() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select actor_id from tessera_host_operations`;
  },
);

/** Read every denial of the audit. */
const denials = Effect.gen(
  /** Query the refused entries. */
  function* readDenials() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select action, event, result from tessera_audit where result = 'denied'`;
  },
);

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the listed fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Require the public error of a call. */
function expectRefused(outcome: unknown, tag: string) {
  expect(outcome).toMatchObject({
    failure: {
      _tag: tag,
    },
  });
}

/** Require that all three calls failed with the same public error. */
function expectAllRefused(outcomes: Readonly<Record<string, unknown>>, tag: string) {
  for (const outcome of Object.values(outcomes)) {
    expectRefused(outcome, tag);
  }
}

/** Require an entry for every action, of which only the start is available. */
function expectOnlyStartAvailable(support: readonly CiSupport[]) {
  /** Keep the actions without a reason against them. */
  function isAvailable({ reason }: CiSupport) {
    return reason === null;
  }

  /** Name the action of an entry. */
  function actionOf({ action }: CiSupport) {
    return action;
  }

  expect(support).toHaveLength(5);

  expect(support.filter(isAvailable).map(actionOf)).toEqual(["ci.run"]);
}

/** Require the same reason for every action. */
function expectEveryReason(support: readonly CiSupport[], expected: string) {
  expect(support).toHaveLength(5);

  for (const { reason } of support) {
    expect(reason).toBe(expected);
  }
}

/** Require that the texts hold neither the credential nor the definition. */
function expectNoSecrets(observed: unknown) {
  const written = JSON.stringify(observed);

  expect(written).not.toContain(syntheticToken);

  expect(written).not.toContain("echo inert");

  expect(written).not.toContain("runs-on");
}

/** Register the tests of CI actions through the API and the CLI. */
function testLocalCi({ database }: DatabaseFixture) {
  /** Run one scenario against the database of the current test. */
  function run<A, E>(
    program: Effect.Effect<
      A,
      E,
      /** Access to the database of the test. */
      | SqlClient.SqlClient
      /** Lifetime of the servers and listeners. */
      | Scope.Scope
    >,
  ) {
    return database().runPromise(Effect.scoped(program));
  }

  test.each(forms)(
    "starts one run through the API on the %s host and never again",
    /** Repeat the request, also through a new listener. */
    function startOnce(form) {
      return run(
        Effect.gen(
          /** Start, repeat and restart. */
          function* repeatStart() {
            const world = yield* openScenario(database, form);

            const authority = yield* world.approveStart(sound);

            const request = {
              payload: sound,
            };

            const receipt = yield* world.api.ciStart(request);

            expectEqual(receipt, publishedBy(authority));

            expectEqual(yield* world.api.ciStart(request), receipt);

            const restarted = yield* listen(world.connected);

            expectEqual(yield* restarted.ciStart(request), receipt);

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  test(
    "launches once for two clients that race with the same request",
    /** An uncertain answer of the loser resolves to the receipt of the winner. */
    function raceClients() {
      return run(
        Effect.gen(
          /** Start through two listeners at once, then repeat. */
          function* startConcurrently() {
            const world = yield* openScenario(database);

            const authority = yield* world.approveStart(sound);

            const second = yield* listen(world.connected);

            const request = {
              payload: sound,
            };

            const answers = yield* Effect.all(
              [world.api.ciStart(request), second.ciStart(request)],
              {
                concurrency: 2,
              },
            );

            const settled = yield* world.api.ciStart(request);

            expectEqual(settled, publishedBy(authority));

            expectResolved(answers, settled);

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  /** Require every racing answer to be the settled receipt or one uncertain receipt. */
  function expectResolved(
    answers: ReadonlyArray<{
      /** Say what is known about the start. */
      readonly result: string;
    }>,
    settled: unknown,
  ) {
    /** Detect an answer without a known outcome. */
    function isUncertain({
      result,
    }: {
      /** Say what is known about the start. */
      readonly result: string;
    }) {
      return result === "uncertain";
    }

    /** Detect an answer with a known outcome. */
    function isKnown(answer: {
      /** Say what is known about the start. */
      readonly result: string;
    }) {
      return !isUncertain(answer);
    }

    expect(answers.filter(isUncertain).length).toBeLessThanOrEqual(1);

    for (const answer of answers.filter(isKnown)) {
      expect(answer).toEqual(settled);
    }
  }

  test(
    "previews the terms and the support list without an effect",
    /** The digest is the one of an independently planned intent. */
    function previewStart() {
      return run(
        Effect.gen(
          /** Preview and then look for effects. */
          function* preview() {
            const world = yield* openScenario(database);

            const shown = yield* world.api.ciPreview({
              payload: sound,
            });

            expectFields(shown, {
              reason: null,
              terms: {
                action: "ci.run",
                target: ciSite.alias,
                candidate: ciRevisions.main,
                inputDigest: hostInputDigest(world.planStart(sound)),
              },
            });

            expectOnlyStartAvailable(shown.support);

            expectEqual(world.ci.forge.launches(), []);

            expectEqual(yield* storedOperations, []);

            expectNoSecrets(shown);
          },
        ),
      );
    },
  );

  test(
    "lists the operation with its approved commit and the gate",
    /** The gate follows the run of the host. */
    function showState() {
      return run(
        Effect.gen(
          /** Start, read, finish the run and read again. */
          function* readState() {
            const world = yield* openScenario(database);

            const authority = yield* world.approveStart(sound);

            yield* world.api.ciStart({
              payload: sound,
            });

            const reader = {
              projectId: start.projectId,
              actorId: owner.actorId,
              runId: start.runId,
            };

            const direct = readCi(reader, {
              ...world.services,
              write: denyWrite,
            });

            const pending = yield* stateOf(world.api, sound);

            expectFields(pending.operations, [
              {
                operationId: authority.grant,
                action: "ci.run",
                approved: {
                  ref: "main",
                  revision: ciRevisions.main,
                },
                gate: "inconclusive",
              },
            ]);

            expectEqual(pending.operations, (yield* direct).operations);

            world.ci.forge.setRun(firstRun, {
              phase: "completed",
              conclusion: "success",
            });

            const finished = yield* stateOf(world.api, sound);

            expectFields(finished.operations, [
              {
                gate: "eligible",
              },
            ]);

            expectEqual(finished.operations, (yield* direct).operations);

            expectOnlyStartAvailable(finished.support);

            expectNoSecrets([pending, finished]);
          },
        ),
      );
    },
  );

  test.each([
    {
      resource: "ciPreview",
      action: "read.ciPreview",
      event: "read",
    },
    {
      resource: "ciStart",
      action: "ci.run",
      event: "start",
    },
    {
      resource: "ciState",
      action: "read.ciState",
      event: "read",
    },
  ] as const)(
    "refuses only $resource without its grant",
    /** The refusal is audited once and the other two operations still work. */
    function withholdOne({ resource, action, event }) {
      return run(
        Effect.gen(
          /** Call the refused operation, then the other two. */
          function* callUngranted() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            /** Refuse exactly one resource. */
            function allow(asked: Parameters<ClientSession["allow"]>[0]) {
              return asked.operation !== resource;
            }

            const barred = yield* listen({
              ...world.connected,
              allow,
            });

            const calls: Readonly<
              Record<
                typeof resource,
                Effect.Effect<
                  unknown,
                  /** Receive any failure of a call. */
                  unknown
                >
              >
            > = {
              ciPreview: barred.ciPreview({
                payload: sound,
              }),
              ciStart: barred.ciStart({
                payload: sound,
              }),
              ciState: stateOf(barred, sound),
            };

            const requests = world.ci.forge.requests().length;

            expectRefused(yield* Effect.result(calls[resource]), "Forbidden");

            expectEqual(world.ci.forge.requests().length, requests);

            expectEqual(world.ci.forge.launches(), []);

            expectEqual(yield* denials, [
              {
                action,
                event,
                result: "denied",
              },
            ]);

            const outcomes = yield* callAll(barred, sound);

            for (const [name, outcome] of Object.entries(outcomes)) {
              expectGrantOutcome(outcome, name === resource);
            }
          },
        ),
      );
    },
  );

  /** Require a failure for the withheld operation and an answer for every other one. */
  function expectGrantOutcome(
    outcome: Result.Result<
      unknown,
      /** Receive any failure of a call. */
      unknown
    >,
    isWithheld: boolean,
  ) {
    expect(Result.isFailure(outcome)).toBe(isWithheld);
  }

  test(
    "refuses all three operations when the guided host hides the execution",
    /** The same requests pass through the listener with the read. */
    function hideExecution() {
      return run(
        Effect.gen(
          /** Call without the read of the execution, then with it. */
          function* callHidden() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            /** Refuse every action at the guided host. */
            function deny() {
              return false;
            }

            const hidden = yield* listen({
              ...world.connected,
              guided: {
                ...world.session.guided,
                allow: deny,
              },
            });

            const requests = world.ci.forge.requests().length;

            expectAllRefused(yield* callAll(hidden, sound), "Forbidden");

            expectEqual(world.ci.forge.requests().length, requests);

            expectEqual(world.ci.forge.launches(), []);

            expectFields(
              yield* world.api.ciStart({
                payload: sound,
              }),
              {
                result: "published",
              },
            );
          },
        ),
      );
    },
  );

  test(
    "answers an unknown execution as missing",
    /** The known execution is the control. */
    function missExecution() {
      return run(
        Effect.gen(
          /** Call with an unknown execution, then with the known one. */
          function* callUnknown() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            const requests = world.ci.forge.requests().length;

            const unknown = {
              ...sound,
              executionId: decodeExecution("EXEC-unknown"),
            };

            expectAllRefused(yield* callAll(world.api, unknown), "NotFound");

            expectEqual(world.ci.forge.requests().length, requests);

            expectEqual(world.ci.forge.launches(), []);

            expectFields(
              yield* world.api.ciStart({
                payload: sound,
              }),
              {
                result: "published",
              },
            );
          },
        ),
      );
    },
  );

  test(
    "answers an unknown alias and an alias without a decision alike",
    /** Neither answer tells which aliases exist. A session without CI gets the same. */
    function hideAliases() {
      return run(
        Effect.gen(
          /** Compare the preview, the state and the start of each case. */
          function* compareAnswers() {
            const world = yield* openScenario(database);

            world.decisions.splice(0);

            const unknown = {
              ...sound,
              repository: "unknown-alias",
            };

            const requests = world.ci.forge.requests().length;

            const preview = yield* world.api.ciPreview({
              payload: sound,
            });

            expectFields(preview, {
              reason: "notAdopted",
              terms: null,
            });

            expectEveryReason(preview.support, "notAdopted");

            expectEqual(
              yield* world.api.ciPreview({
                payload: unknown,
              }),
              preview,
            );

            const state = yield* stateOf(world.api, sound);

            expectEqual(state.operations, []);

            expectEveryReason(state.support, "notAdopted");

            expectEqual(yield* stateOf(world.api, unknown), state);

            expectEqual(world.ci.forge.requests().length, requests);

            for (const payload of [sound, unknown]) {
              expectEqual(
                yield* world.api.ciStart({
                  payload,
                }),
                refusedWith("notAdopted"),
              );
            }

            const bare = yield* listen(world.session);

            expectEqual(
              yield* bare.ciPreview({
                payload: sound,
              }),
              preview,
            );

            expectEqual(
              yield* bare.ciStart({
                payload: sound,
              }),
              refusedWith("notAdopted"),
            );

            expectEqual(yield* stateOf(bare, sound), state);

            expectEqual(world.ci.forge.launches(), []);

            // The neighbour: the same alias with its decision starts.
            world.decisions.push(world.ci.decision(start.projectId));

            yield* world.approveStart(sound);

            expectFields(
              yield* world.api.ciStart({
                payload: sound,
              }),
              {
                result: "published",
              },
            );
          },
        ),
      );
    },
  );

  test(
    "lists an earlier start in the state after its decision ended",
    /** A repeat starts nothing. The state keeps the operation, without a permitted branch. */
    function endDecision() {
      return run(
        Effect.gen(
          /** Start, end the decision, then repeat and read. */
          function* repeatWithoutDecision() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            const request = {
              payload: sound,
            };

            const { operationId } = yield* world.api.ciStart(request);

            world.decisions.splice(0);

            const repeated = yield* world.api.ciStart(request);

            expectFields(
              [repeated],
              [
                {
                  result: "refused",
                  reason: "notAdopted",
                },
              ],
            );

            const state = yield* stateOf(world.api, sound);

            expectFields(state.operations, [
              {
                operationId,
                approved: {
                  ref: null,
                  revision: ciRevisions.main,
                },
              },
            ]);

            expectEveryReason(state.support, "notAdopted");

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  test.each([
    {
      cause: "a commit target",
      reason: "exactCommit",
      changes: {
        target: {
          kind: "commit",
          revision: ciRevisions.main,
        },
      },
    },
    {
      cause: "another workflow",
      reason: "workflow",
      changes: {
        workflowId: "466375731",
      },
    },
    {
      cause: "another branch",
      reason: "ref",
      changes: {
        target: {
          kind: "branch",
          ref: "feature/one",
          revision: ciRevisions.feature,
        },
      },
    },
    {
      cause: "an additional input",
      reason: "inputs",
      changes: {
        inputs: {
          operation: "op-1",
          mode: "pass",
          extra: "1",
        },
      },
    },
  ] satisfies ReadonlyArray<{
    /** Name the cause in the title. */
    cause: string;
    /** Name the expected reason. */
    reason: string;
    /** Replace fields of the sound request. */
    changes: Partial<Payload>;
  }>)(
    "refuses a start for $cause with its reason",
    /** The refused receipt names no operation. The sound request is the control. */
    function refusePlan({ reason, changes }) {
      return run(
        Effect.gen(
          /** Start the changed request, then the sound one. */
          function* refuseThenStart() {
            const world = yield* openScenario(database);

            const refused: Payload = {
              ...sound,
              ...changes,
              requestId: decodeRequest("REQUEST-refused"),
            };

            yield* world.approveStart(refused);

            expectEqual(
              yield* world.api.ciStart({
                payload: refused,
              }),
              refusedWith(reason),
            );

            expectEqual(world.ci.forge.launches(), []);

            yield* world.approveStart(sound);

            expectFields(
              yield* world.api.ciStart({
                payload: sound,
              }),
              {
                result: "published",
              },
            );
          },
        ),
      );
    },
  );

  test(
    "forbids a start without an approval and every call without the repository read",
    /** Each refusal passes once its cause is gone. */
    function denyAuthority() {
      return run(
        Effect.gen(
          /** Start without an approval, then lose and regain the repository read. */
          function* loseAccess() {
            const world = yield* openScenario(database);

            const request = {
              payload: sound,
            };

            expectRefused(yield* Effect.result(world.api.ciStart(request)), "Forbidden");

            expectEqual(world.ci.forge.launches(), []);

            expectEqual(yield* denials, [
              {
                action: "ci.run",
                event: "write",
                result: "denied",
              },
            ]);

            yield* world.approveStart(sound);

            world.facts.readable.delete(ciSite.alias);

            expectAllRefused(yield* callAll(world.api, sound), "Forbidden");

            expectEqual(world.ci.forge.launches(), []);

            world.facts.readable.add(ciSite.alias);

            expectFields(yield* world.api.ciStart(request), {
              result: "published",
            });
          },
        ),
      );
    },
  );

  test(
    "answers a silent host as unavailable and a lost launch as uncertain",
    /** The repeat of an uncertain start sends nothing. */
    function loseAnswers() {
      return run(
        Effect.gen(
          /** Preview a silent host, then start with a lost answer. */
          function* startDuringOutage() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            const preview = world.api.ciPreview({
              payload: sound,
            });

            expectFields(yield* preview, {
              reason: null,
            });

            world.ci.forge.control("lose");

            const request = {
              payload: sound,
            };

            const lost = yield* world.api.ciStart(request);

            expectFields(lost, {
              result: "uncertain",
            });

            expectFields(yield* world.api.ciStart(request), {
              result: "uncertain",
            });

            expectEqual(world.ci.forge.launches().length, 1);

            world.servers.first.answer(routes.github.repository(ciSite.path), {
              status: 503,
              headers: {},
              body: {},
            });

            expectRefused(yield* Effect.result(preview), "ServiceUnavailable");

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  test(
    "hides the receipt when the grant ends during the launch",
    /** The operation is stored and the same request returns its receipt later. */
    function revokeDuringLaunch() {
      return run(
        Effect.gen(
          /** Revoke while the host receives the launch, then repeat with a grant. */
          function* revokeAndRepeat() {
            const world = yield* openScenario(database);

            const authority = yield* world.approveStart(sound);

            const grant = sessionGrant();

            const barred = yield* listen({
              ...world.connected,
              allow: grant.allow,
            });

            world.ci.forge.onLaunch(grant.revoke);

            const request = {
              payload: sound,
            };

            expectRefused(yield* Effect.result(barred.ciStart(request)), "Forbidden");

            expectFields(yield* storedOperations, [
              {
                actor_id: owner.actorId,
              },
            ]);

            expectEqual(yield* world.api.ciStart(request), publishedBy(authority));

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  /** Send one body with the token of the server and receive the status. */
  function statusOf(api: Api, target: string, body: unknown) {
    /** Post the JSON text. */
    async function send() {
      const response = await fetch(api.server.origin + target, {
        method: "POST",
        headers: {
          authorization: `Bearer ${Redacted.value(api.server.token)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });

      return response.status;
    }

    return Effect.promise(send);
  }

  /** Build the given number of inputs. */
  function inputsOf(count: number) {
    /** Name one input by its position. */
    function entry(_value: unknown, at: number) {
      return [`input-${at}`, "1"];
    }

    return Object.fromEntries(
      Array.from(
        {
          length: count,
        },
        entry,
      ),
    );
  }

  /** Target a branch with the given name. */
  function branchNamed(ref: string, revision: string = ciRevisions.main) {
    return {
      target: {
        kind: "branch",
        ref,
        revision,
      },
    };
  }

  test.each([
    [
      "an actor",
      {
        actorId: owner.actorId,
      },
    ],
    [
      "a binding",
      {
        binding: {},
      },
    ],
    [
      "a grant",
      {
        grant: "GRANT-1",
      },
    ],
    [
      "a scope",
      {
        scope: {},
      },
    ],
    [
      "a decision",
      {
        decision: {},
      },
    ],
    [
      "a workflow ID of 33 digits",
      {
        workflowId: "1".repeat(33),
      },
    ],
    [
      "a workflow ID with a letter",
      {
        workflowId: "4663757a0",
      },
    ],
    ["a revision of 39 digits", branchNamed("main", "a".repeat(39))],
    ["a revision in upper case", branchNamed("main", "A".repeat(40))],
    ["a branch of 256 characters", branchNamed("b".repeat(256))],
    [
      "26 inputs",
      {
        inputs: inputsOf(26),
      },
    ],
    [
      "an input value of 129 characters",
      {
        inputs: {
          operation: "v".repeat(129),
        },
      },
    ],
  ])(
    "rejects %s as invalid without a request",
    /** Both routes answer 400. */
    function rejectInput(_name, changes) {
      return run(
        Effect.gen(
          /** Post the changed body to both routes. */
          function* postInvalid() {
            const world = yield* openScenario(database);

            const requests = world.ci.forge.requests().length;

            const body = {
              ...sound,
              ...changes,
            };

            expectEqual(yield* statusOf(world.api, "/v1/ci/preview", body), 400);

            expectEqual(yield* statusOf(world.api, "/v1/ci", body), 400);

            expectEqual(world.ci.forge.requests().length, requests);
          },
        ),
      );
    },
  );

  test.each([
    [
      "a workflow ID of 32 digits",
      {
        workflowId: "1".repeat(32),
      },
    ],
    ["a branch of 255 characters", branchNamed("b".repeat(255))],
    [
      "25 inputs",
      {
        inputs: inputsOf(25),
      },
    ],
    [
      "an input value of 128 characters",
      {
        inputs: {
          operation: "v".repeat(128),
        },
      },
    ],
  ])(
    "accepts %s at the limit",
    /** The preview judges the request instead of rejecting its form. */
    function acceptLimit(_name, changes) {
      return run(
        Effect.gen(
          /** Post the body at the limit. */
          function* postLimit() {
            const world = yield* openScenario(database);

            const body = {
              ...sound,
              ...changes,
            };

            expectEqual(yield* statusOf(world.api, "/v1/ci/preview", body), 200);

            expectEqual(world.ci.forge.launches(), []);
          },
        ),
      );
    },
  );

  test(
    "refuses another project and stores the actor of the session",
    /** The project of the session is the control. */
    function guardScope() {
      return run(
        Effect.gen(
          /** Call for another project, then for the own one. */
          function* callForeign() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            const requests = world.ci.forge.requests().length;

            const foreign = {
              ...sound,
              projectId: decodeProject("PROJECT-other"),
            };

            expectAllRefused(yield* callAll(world.api, foreign), "Forbidden");

            expectEqual(world.ci.forge.requests().length, requests);

            expectEqual(world.ci.forge.launches(), []);

            yield* world.api.ciStart({
              payload: sound,
            });

            expectEqual(yield* storedOperations, [
              {
                actor_id: owner.actorId,
              },
            ]);

            const sql = yield* SqlClient.SqlClient;

            expectNoSecrets(yield* sql`select to_jsonb(entry) as entry from tessera_audit entry`);
          },
        ),
      );
    },
  );

  test(
    "keeps the operation when the client ends its connection during the launch",
    /** The launch is sent once and the state later shows its effect. */
    function disconnect() {
      return run(
        Effect.gen(
          /** Abort the request while the host receives the launch, then read. */
          function* abortStart() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            const controller = new AbortController();

            /** End the connection of the client. */
            function abort() {
              controller.abort();
            }

            world.ci.forge.onLaunch(abort);

            /** Send the start and report whether the client got no answer. */
            function send() {
              return fetch(world.api.server.origin + "/v1/ci", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${Redacted.value(world.api.server.token)}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(sound),
                signal: controller.signal,
              }).then(answered, aborted);
            }

            expectEqual(yield* Effect.promise(send), "aborted");

            const state = yield* stateOf(world.api, sound).pipe(
              Effect.repeat({
                until: isObserved,
                schedule: Schedule.spaced(10),
                times: 500,
              }),
            );

            expectFields(state.operations, [
              {
                state: "observed",
              },
            ]);

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  /** Name the outcome of an answered request. */
  function answered() {
    return "answered";
  }

  /** Name the outcome of an aborted request. */
  function aborted() {
    return "aborted";
  }

  /** Detect a state whose only operation has its stored effect. */
  function isObserved({
    operations,
  }: {
    /** List the operations of the run. */
    readonly operations: ReadonlyArray<{
      /** Say what is known about the effect. */
      readonly state: string;
    }>;
  }) {
    return operations[0]?.state === "observed";
  }

  test(
    "prints through the CLI what the API client receives",
    /** Preview, run and state exit with 0. */
    function printObjects() {
      return run(
        Effect.gen(
          /** Run each command and compare it with the client. */
          function* compareObjects() {
            const world = yield* openScenario(database);

            yield* world.approveStart(sound);

            const server = world.api.server;

            const request = {
              payload: sound,
            };

            expectEqual(
              yield* invoke(server, ["ci", "preview", ...flagsOf(sound)]),
              yield* world.api.ciPreview(request),
            );

            const receipt = yield* invoke(server, ["ci", "run", ...flagsOf(sound)]);

            expectEqual(receipt, yield* world.api.ciStart(request));

            expectEqual(
              yield* invoke(server, ["ci", "state", ...stateFlags(sound)]),
              yield* stateOf(world.api, sound),
            );

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  test(
    "refuses a CLI run without a branch as an exact commit",
    /** A refused receipt is an answer, so the exit code is 0. */
    function runCommit() {
      return run(
        Effect.gen(
          /** Run without the branch. */
          function* runWithoutBranch() {
            const world = yield* openScenario(database);

            const pinned: Payload = {
              ...sound,
              target: {
                kind: "commit",
                revision: ciRevisions.main,
              },
            };

            yield* world.approveStart(pinned);

            expectEqual(
              yield* invoke(world.api.server, ["ci", "run", ...flagsOf(pinned)]),
              refusedWith("exactCommit"),
            );

            expectEqual(world.ci.forge.launches(), []);
          },
        ),
      );
    },
  );

  test(
    "splits a CLI input at its first equals sign and rejects a malformed one",
    /** An invalid input sends no request. */
    function parseInputs() {
      return run(
        Effect.gen(
          /** Preview a value with the sign, then pass malformed inputs. */
          function* passInputs() {
            const world = yield* openScenario(database);

            const server = world.api.server;

            const signed = {
              ...sound,
              inputs: {
                operation: "a=b",
                mode: "pass",
              },
            };

            expectFields(yield* invoke(server, ["ci", "preview", ...flagsOf(signed)]), {
              terms: {
                inputDigest: hostInputDigest(world.planStart(signed)),
              },
            });

            const requests = world.ci.forge.requests().length;

            const bare = flagsOf({
              ...sound,
              inputs: {},
            });

            for (const inputs of [["operation"], ["=op-1"], ["mode=pass", "mode=pass"]]) {
              const args = [...bare, ...inputs.flatMap(inputFlag)];

              yield* invoke(server, ["ci", "preview", ...args], 2, "invalid");

              yield* invoke(server, ["ci", "run", ...args], 2, "invalid");
            }

            expectEqual(world.ci.forge.requests().length, requests);
          },
        ),
      );
    },
  );

  test(
    "repeats a CLI run once after a lost answer and launches once",
    /** The relay drops the first receipt. */
    function loseReply() {
      return run(
        Effect.gen(
          /** Run through the interrupted connection. */
          function* runInterrupted() {
            const world = yield* openScenario(database);

            const authority = yield* world.approveStart(sound);

            const relay = yield* interruptedConnection(world.api.server);

            const receipt = yield* invoke(relay, ["ci", "run", ...flagsOf(sound)]);

            // The relay of the fixture has to drop the receipt of this route too.
            expectEqual(relay.lostReceipt(), true);

            expectEqual(receipt, publishedBy(authority));

            expectEqual(world.ci.forge.launches().length, 1);
          },
        ),
      );
    },
  );

  test(
    "exits as forbidden from the CLI without the grant",
    /** No command reaches the host. */
    function runUngranted() {
      return run(
        Effect.gen(
          /** Run every command through a session without grants. */
          function* runBarred() {
            const world = yield* openScenario(database);

            /** Deny every permission request. */
            function deny() {
              return false;
            }

            const barred = yield* listen({
              ...world.connected,
              allow: deny,
            });

            const requests = world.ci.forge.requests().length;

            const commands = [
              ["ci", "preview", ...flagsOf(sound)],
              ["ci", "run", ...flagsOf(sound)],
              ["ci", "state", ...stateFlags(sound)],
            ];

            for (const args of commands) {
              yield* invoke(barred.server, args, 3, "forbidden");
            }

            expectEqual(world.ci.forge.requests().length, requests);
          },
        ),
      );
    },
  );
}

/** Name the flags that select the execution and the repository. */
function stateFlags({ projectId, runId, executionId, repository }: Payload) {
  return [
    "--project",
    projectId,
    "--run",
    runId,
    "--execution",
    executionId,
    "--repository",
    repository,
  ];
}

/** Name the flag of one input. */
function inputFlag(input: string) {
  return ["--input", input];
}

/** Join the name and the value of one input. */
function assignment([name, value]: [string, string]) {
  return `${name}=${value}`;
}

/** Name the flags of a branch, which a commit target does not have. */
function branchFlags(target: CiTarget) {
  return target.kind === "branch" ? ["--branch", target.ref] : [];
}

/** Name the flags of a preview or a run. */
function flagsOf(payload: Payload) {
  const { requestId, workflowId, target, inputs } = payload;

  return [
    ...stateFlags(payload),
    "--request",
    requestId,
    "--workflow",
    workflowId,
    "--revision",
    target.revision,
    ...branchFlags(target),
    ...Object.entries(inputs).map(assignment).flatMap(inputFlag),
  ];
}

/** Require the exit code and the error, with no signal and no further output. */
function expectStopped(
  observed: {
    /** List the unread lines. */
    readonly remaining: readonly string[];
    /** Describe the exit. */
    readonly exit: unknown;
  },
  code: number,
  error?: string,
) {
  expect(observed).toEqual({
    remaining: [],
    exit: {
      code,
      signal: null,
      stderr: error
        ? JSON.stringify({
            error,
          }) + "\n"
        : "",
    },
  });
}

/** Run the command, verify its exit and return its first output on success. */
function invoke(server: Connection, args: string[], code = 0, error?: string) {
  return Effect.gen(
    /** Start the CLI and wait for its end. */
    function* runCommand() {
      const child = yield* terminal(server, args);

      const output = code === 0 ? yield* child.next : undefined;

      const observed = {
        remaining: yield* child.remaining,
        exit: yield* child.exit,
      };

      expectStopped(observed, code, error);

      return output;
    },
  );
}

postgresSuite("CI actions through the API and the CLI", testLocalCi);
