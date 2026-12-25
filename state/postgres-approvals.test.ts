import { SqlClient, type SqlConnection } from "effect/sql";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { auditHistory, decideApproval } from "./postgres-approvals.ts";
import { claimReply, observeDecisions } from "./postgres-decisions.ts";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";

const plan = {
  projectId: "PROJECT-a",
  requestId: "REQUEST-a",
  approvalId: "APPROVAL-a",
  actorId: "ACTOR-owner",
  approverId: "ACTOR-lead",
  action: "repository.write",
  target: "repo-a",
  candidate: "rev-a",
  stageId: "STAGE-build",
  environment: "preview",
  inputDigest: "a".repeat(64),
  policy: "policy-1",
  expiresAt: Date.UTC(2099, 0, 1),
};

const principal = {
  actorId: plan.actorId,
  projectId: plan.projectId,
  role: "operator",
};

const lead = {
  ...principal,
  actorId: plan.approverId,
  role: "approver",
};

const auditor = {
  ...principal,
  actorId: "ACTOR-audit",
  role: "auditor",
};

/** Build access facts for the plan, defaulting the lineage role to implementer. */
function facts(role = "implementer") {
  const { actorId, projectId, target, stageId, environment, action } = plan;

  const context = {
    actorId,
    projectId,
    stageId,
    environment,
  };

  return {
    ...context,
    action,
    resource: {
      projectId,
      target,
    },
    lineage: [
      {
        ...context,
        target,
        role,
      },
    ],
    tools: [action],
  };
}

postgresSuite(
  "approval ledger",
  /** Verify approval authorization, audit isolation, concurrency, recovery, and revocation in PostgreSQL. */
  function verifyApprovalLedger({ database, reconnect }) {
    /** Submit an approval event, defaulting the live plan to the requested scope. */
    const submit = (
      event: string,
      caller = principal,
      access: unknown = facts(),
      scope = plan,
      live = scope,
    ) =>
      database().runPromise(
        decideApproval(
          {
            event,
            scope,
          },
          Effect.succeed({
            caller,
            access,
            live,
          }),
        ),
      );

    /** Fetch audit history for the plan's request, defaulting to the auditor. */
    const history = (caller = auditor) =>
      database().runPromise(auditHistory(plan.requestId, Effect.succeed(caller)));

    /** Run database migrations and verify that a new approval request becomes pending. */
    async function open() {
      await database().runPromise(migrate);

      expectPendingRequest(await submit("request"), {
        result: "pending",
      });
    }

    /** The ledger marks the initial approval request as pending. */
    function expectPendingRequest(observed: Awaited<ReturnType<typeof submit>>, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "a denied pre-run request survives reconnect without exposing credentials or unrelated history",
      /** The ledger preserves pre-run denials across reconnections without exposing credentials or unrelated history. */
      async function protectDenialAfterReconnect() {
        await database().runPromise(migrate);

        const denied = await submit("request", principal, {
          ...facts(),
          credential: "private-test-marker",
        });

        expectCredentialRequestDenied(denied, {
          result: "denied",
          reason: "invalid",
        });

        await reconnect();

        await expectOperatorHistoryError(history(principal), "AuditForbidden");

        expectEmptyForeignHistory(
          await history({
            ...auditor,
            projectId: "PROJECT-b",
          }),
          [],
        );

        const entries = await history();

        expectSingleInvalidRequestEntry(entries, [
          {
            actor_id: plan.actorId,
            reason: "invalid",
            event: "request",
          },
        ]);

        expectCredentialOmitted(JSON.stringify(entries), "private-test-marker");
      },
    );

    /** The ledger denies the request as invalid when access facts include a credential. */
    function expectCredentialRequestDenied(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Requesting audit history as the operator raises an error after reconnection. */
    async function expectOperatorHistoryError(observed: Promise<unknown>, expected: string) {
      await expect(observed).rejects.toMatchObject({
        _tag: expected,
      });
    }

    /** An auditor from another project receives no history for this request. */
    function expectEmptyForeignHistory(
      observed: readonly SqlConnection.Row[],
      expected: readonly [],
    ) {
      expect(observed).toEqual(expected);
    }

    /** One surviving audit entry identifies the original actor and records the invalid request. */
    function expectSingleInvalidRequestEntry(
      observed: readonly SqlConnection.Row[],
      expected: object,
    ) {
      expect(observed).toMatchObject(expected);
    }

    /** The serialized audit history omits the submitted credential marker. */
    function expectCredentialOmitted(observed: string, expected: string) {
      expect(observed).not.toContain(expected);
    }

    test(
      "a competing answer and cancellation produce exactly one terminal decision",
      /** Concurrent approval and cancellation produce exactly one final decision. */
      async function raceApprovalAgainstCancellation() {
        await open();

        const results = await Promise.all([submit("approve", lead), submit("cancel")]);

        /** Return true when the competing action receives a denial. */
        function isDeniedDecision(x: NonNullable<typeof results>[number]) {
          return x.result === "denied";
        }

        /** Keep the denied results of competing decisions. */
        function deniedDecisions() {
          return results.filter(isDeniedDecision);
        }

        expectSingleRaceDenial(deniedDecisions(), 1);

        /** Return true when the action consumes or cancels the approval. */
        function isConsumedOrCancelled(x: NonNullable<typeof results>[number]) {
          return x.result === "consumed" || x.result === "cancelled";
        }

        /** Look for a consumed or cancelled approval. */
        function hasTerminalDecision() {
          return results.some(isConsumedOrCancelled);
        }

        expectConsumptionOrCancellation(hasTerminalDecision(), true);

        expectApprovalDenial(await submit("approve", lead), {
          result: "denied",
        });
      },
    );

    /** The ledger denies exactly one of the two competing actions. */
    function expectSingleRaceDenial(observed: unknown, expected: number) {
      expect(observed).toHaveLength(expected);
    }

    /** At least one competing action consumes or cancels the approval. */
    function expectConsumptionOrCancellation(observed: boolean, expected: boolean) {
      expect(observed).toBe(expected);
    }

    /**
     * Check the recorded refusal of a decision or its replay.
     * @param observed - Submission result.
     * @param expected - Required denial fields.
     * @returns Nothing; a mismatch fails the test.
     */
    function expectApprovalDenial(observed: Awaited<ReturnType<typeof submit>>, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "bind answers to the authorized reviewer and current plan",
      /** The ledger requires the designated reviewer and an unchanged, current plan. */
      async function enforceReviewerAndPlan() {
        await open();

        expectApprovalDenial(await submit("approve", principal), {
          result: "denied",
        });

        expectApprovalDenial(await submit("override", lead), {
          result: "denied",
        });

        for (const change of [
          {
            candidate: "rev-b",
          },
          {
            inputDigest: "b".repeat(64),
          },
          {
            target: "repo-b",
          },
          {
            policy: "policy-2",
          },
        ]) {
          expectApprovalDenial(
            await submit("approve", lead, facts(), {
              ...plan,
              ...change,
            }),
            {
              result: "denied",
            },
          );
        }

        expectStaleCandidateDenial(
          await submit("approve", lead, facts(), plan, {
            ...plan,
            candidate: "rev-b",
          }),
          {
            result: "denied",
            reason: "stale",
          },
        );

        expectForbiddenOverrideEntry(
          await history(),
          expect.objectContaining({
            event: "override",
            reason: "forbidden",
          }),
        );
      },
    );

    /** The ledger denies approval as stale when the live candidate changes. */
    function expectStaleCandidateDenial(
      observed: Awaited<ReturnType<typeof submit>>,
      expected: unknown,
    ) {
      expect(observed).toEqual(expected);
    }

    /** The audit history records the override attempt as forbidden. */
    function expectForbiddenOverrideEntry(
      observed: readonly SqlConnection.Row[],
      expected: unknown,
    ) {
      expect(observed).toContainEqual(expected);
    }

    test(
      "forged scope cannot attribute a denial to a different target or policy",
      /** Forged approval details cannot change the target or policy recorded for denials. */
      async function preventForgedAuditAttribution() {
        await open();

        const forged = {
          ...plan,
          target: "forged-target",
          policy: "forged-policy",
        };

        await submit("approve", principal, facts(), forged, plan);

        await submit("approve", lead, facts(), forged, plan);

        const entries = await history();

        expectOrderedDenialReasons(entries, [
          {
            result: "pending",
          },
          {
            reason: "forbidden",
          },
          {
            reason: "mismatch",
          },
        ]);

        expectForgedDetailsOmitted(JSON.stringify(entries), "forged");
      },
    );

    /** History shows the pending request, then a forbidden attempt, then a scope mismatch. */
    function expectOrderedDenialReasons(observed: readonly SqlConnection.Row[], expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** The serialized audit history contains neither the forged target nor the forged policy. */
    function expectForgedDetailsOmitted(observed: string, expected: string) {
      expect(observed).not.toContain(expected);
    }

    test(
      "foreign project metadata never enters local audit history",
      /** The ledger keeps another project's plan details out of local audit history. */
      async function isolateProjectAuditHistory() {
        await database().runPromise(migrate);

        const foreign = {
          ...plan,
          projectId: "PROJECT-b",
          policy: "foreign-policy",
          target: "foreign-target",
          approvalId: "APPROVAL-foreign",
        };

        expectApprovalDenial(await submit("request", principal, facts(), plan, foreign), {
          result: "denied",
          reason: "forbidden",
        });

        const rows = await history();

        expectForeignScopeRedacted(rows, [
          {
            target: "redacted",
            policy: "redacted",
            approval_id: null,
          },
        ]);

        expectNoForeignMetadata(JSON.stringify(rows), "foreign");
      },
    );

    /** The audit entry redacts target and policy and leaves the approval ID null. */
    function expectForeignScopeRedacted(observed: readonly SqlConnection.Row[], expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** The serialized audit history contains no markers from the foreign plan. */
    function expectNoForeignMetadata(observed: string, expected: string) {
      expect(observed).not.toContain(expected);
    }

    test(
      "expired requests cannot become pending",
      /** The ledger denies expired approval requests instead of marking them pending. */
      async function denyExpiredRequests() {
        await database().runPromise(migrate);

        expectApprovalDenial(
          await submit("request", principal, facts(), {
            ...plan,
            expiresAt: 1,
          }),
          {
            result: "denied",
            reason: "expired",
          },
        );
      },
    );

    test(
      "a terminated transaction leaves approval reusable and a lost commit reply cannot duplicate intent",
      /** Retrying after rollback succeeds, but replaying after commit creates no duplicate intent. */
      async function recoverInterruptedApproval() {
        await open();

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database()
          .runPromise(sql`create function stop_intent() returns trigger language plpgsql as $$
 begin perform pg_terminate_backend(pg_backend_pid()); return new; end $$`);

        await database().runPromise(
          sql`create trigger stop before insert on tessera_intents for each row execute function stop_intent()`,
        );

        await expectInterruptedApprovalFailure(submit("approve", lead), Error);

        await reconnect();

        const recovered = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(recovered`drop trigger stop on tessera_intents`);

        expectOnlyOriginalAuditEntry(await history(), 1);

        const accepted = await submit("approve", lead);

        expectRecoveredApprovalConsumed(accepted, {
          result: "consumed",
        });

        await reconnect();

        expectApprovalDenial(await submit("approve", lead), {
          result: "denied",
        });

        const fresh = await database().runPromise(SqlClient.SqlClient);

        const rows = await database().runPromise(
          fresh`select i.operation_id from tessera_intents i join tessera_audit a using(operation_id) where a.result='consumed'`,
        );

        expectSingleAuditedIntent(rows, [
          {
            operation_id: accepted.operationId,
          },
        ]);
      },
    );

    /** The approval attempt throws when PostgreSQL terminates the connection during intent insertion. */
    async function expectInterruptedApprovalFailure(
      observed: ReturnType<typeof submit>,
      expected: ErrorConstructor,
    ) {
      await expect(observed).rejects.toThrow(expected);
    }

    /** Only the initial request remains in audit history after reconnection. */
    function expectOnlyOriginalAuditEntry(
      observed: readonly SqlConnection.Row[],
      expected: number,
    ) {
      expect(observed).toHaveLength(expected);
    }

    /** The reviewer successfully consumes the approval after the interrupted transaction. */
    function expectRecoveredApprovalConsumed(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Exactly one intent matches the consumption record and carries the accepted operation ID. */
    function expectSingleAuditedIntent(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "revocation blocks retry and survives restoration of the old grant",
      /** Restoring the original grant does not allow retries after revocation. */
      async function preserveRevocationAfterGrantRestoration() {
        await open();

        const accepted = await submit("approve", lead);

        expectValidRetryOperation(await submit("retry"), {
          result: "valid",
          operationId: accepted.operationId,
        });

        expectApprovalDenial(await submit("retry", principal, facts("reviewer")), {
          result: "denied",
          reason: "grant",
        });

        expectApprovalDenial(await submit("retry"), {
          result: "denied",
        });

        expectGrantDenialEntry(
          await history(),
          expect.objectContaining({
            event: "retry",
            reason: "grant",
          }),
        );
      },
    );

    /** The initial retry validates the grant and returns the original operation ID. */
    function expectValidRetryOperation(
      observed: Awaited<ReturnType<typeof submit>>,
      expected: unknown,
    ) {
      expect(observed).toEqual(expected);
    }

    /** Audit history records the grant as the reason for denying the retry. */
    function expectGrantDenialEntry(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toContainEqual(expected);
    }

    /** Store the run that the approval and the decisions share. */
    function* insertRun() {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`insert into tessera_runs(project_id,run_id,version)
        values(${plan.projectId},'RUN-a',1)`;

      yield* sql`insert into tessera_executions(project_id,run_id,execution_id,status)
        values(${plan.projectId},'RUN-a','EXEC-a','running')`;
    }

    /** Read every approval and intent as text. */
    function* selectLedger() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select
        (select jsonb_agg(to_jsonb(a))::text from tessera_approvals a) as approvals,
        (select jsonb_agg(to_jsonb(i))::text from tessera_intents i) as intents`;
    }

    /** Claim a question reply and a permission decision beside the open approval. */
    function* claimBothKinds() {
      const run = {
        projectId: plan.projectId,
        runId: "RUN-a",
        executionId: "EXEC-a",
        grantId: "GRANT-a",
        planDigest: plan.inputDigest,
      };

      const decisions = yield* observeDecisions(
        run,
        [
          {
            source: "opencode",
            instance: "INSTANCE-1",
            session: "SESSION-1",
            request: "NATIVE-question",
            shown: {
              kind: "question",
              title: "May the work continue?",
              fields: [
                {
                  key: "note",
                  label: "Note",
                  choices: ["yes"],
                  freeText: true,
                  many: false,
                },
              ],
            },
          },
          {
            source: "opencode",
            instance: "INSTANCE-1",
            session: "SESSION-1",
            request: "NATIVE-permission",
            shown: {
              kind: "permission",
              action: plan.action,
              resources: [plan.target],
              input: "{}",
            },
          },
        ],
        600,
      );

      /** Claim the reply that fits the kind of one decision. */
      function claimFitting({
        projectId,
        decisionId,
        shownDigest,
        shown,
      }: (typeof decisions)[number]) {
        return claimReply(
          {
            projectId,
            decisionId,
          },
          {
            actorId: plan.approverId,
            requestId: `REQUEST-${shown.kind}`,
            seen: shownDigest,
            planDigest: run.planDigest,
            grantId: run.grantId,
            reply:
              shown.kind === "question"
                ? {
                    kind: "answer",
                    values: {
                      note: "yes",
                    },
                  }
                : {
                    kind: "permission",
                    decision: "once",
                  },
          },
        );
      }

      return yield* Effect.forEach(decisions, claimFitting);
    }

    /** Both claims win, and the ledger stays as it was until the approval is consumed once. */
    function expectUntouchedLedger(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "a claimed question reply or permission decision consumes no approval",
      /** The pending approval keeps every byte and can still be consumed once. */
      async function keepApprovalUnused() {
        await open();

        await database().runPromise(Effect.gen(insertRun));

        const before = await database().runPromise(Effect.gen(selectLedger));

        const claims = await database().runPromise(Effect.gen(claimBothKinds));

        const after = await database().runPromise(Effect.gen(selectLedger));

        const consumed = await submit("approve", lead);

        const again = await submit("approve", lead);

        expectUntouchedLedger(
          {
            claims,
            after,
            consumed,
            again,
          },
          {
            claims: [
              {
                _tag: "claimed",
              },
              {
                _tag: "claimed",
              },
            ],
            after: before,
            consumed: {
              result: "consumed",
            },
            again: {
              result: "denied",
            },
          },
        );
      },
    );
  },
);
