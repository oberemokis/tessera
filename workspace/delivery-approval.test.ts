import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { migrate } from "../state/migrations.ts";
import { decideApproval } from "../state/postgres-approvals.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { fixture, temporaryRoot } from "./delivery-fixture.ts";
import { deliveryPlan, type DeliveryPlan } from "./delivery-plan.ts";
import { integrate } from "./delivery.ts";
import { git } from "./git-root.ts";

/** Build request, approval, and role-based retry actions for one delivery scope. */
function ledger(subject: DeliveryPlan["scope"]) {
  const { projectId, target, action } = subject;

  const operator = {
    projectId,
    actorId: "ACTOR-owner",
    role: "operator",
  };

  const approver = {
    projectId,
    actorId: "ACTOR-lead",
    role: "approver",
  };

  const stage = {
    projectId,
    actorId: operator.actorId,
    stageId: "STAGE-delivery",
    environment: "local",
  };

  const scope = {
    ...subject,
    ...stage,
    approverId: approver.actorId,
    requestId: "REQUEST-delivery",
    policy: "policy-1",
    expiresAt: Date.UTC(2099, 0, 1),
  };

  /** Submit approvals as the approver and other events as the operator. */
  function submit(event: string, role = "implementer") {
    const caller = event === "approve" ? approver : operator;

    const access = {
      ...stage,
      action,
      resource: {
        projectId,
        target,
      },
      lineage: [
        {
          ...stage,
          target,
          role,
        },
      ],
      tools: [action],
    };

    return decideApproval(
      {
        scope,
        event,
      },
      Effect.succeed({
        caller,
        live: scope,
        access,
      }),
    );
  }

  /** Retry approval for the supplied role and return both scope and decision. */
  function check(role: string) {
    /** Pair the retry decision with the original delivery approval scope. */
    function pairDecisionWithScope(decision: Effect.Success<ReturnType<typeof submit>>) {
      return {
        scope,
        decision,
      };
    }

    return Effect.map(submit("retry", role), pairDecisionWithScope);
  }

  return {
    request: submit("request"),
    accept: submit("approve"),
    check,
  };
}

postgresSuite(
  "delivery approval",
  /** Test delivery approval, receipt reuse, and access revocation across database connections. */
  function verifyDeliveryApproval({ database, reconnect }) {
    let root: string;

    beforeEach(
      /** Create a fresh temporary delivery directory before each test. */
      function createDeliveryRoot() {
        root = temporaryRoot();
      },
    );

    afterEach(
      /** Remove the temporary delivery directory and its contents after each test. */
      function removeDeliveryRoot() {
        return rmSync(root, {
          force: true,
          recursive: true,
        });
      },
    );

    it(
      "uses the consumed operation after reconnect and denies revoked access to its receipt",
      /** Recover the implementer's receipt after reconnecting but deny access to the reviewer. */
      async function recoverReceiptAfterReconnect() {
        const { project, request, base, revision, verified } = await fixture(root);

        const approval = ledger(deliveryPlan(project, request).scope);

        await database().runPromise(migrate);

        expectPendingApproval(await database().runPromise(approval.request), {
          result: "pending",
        });

        const consumed = await database().runPromise(approval.accept);

        expectConsumedApproval(consumed.result, "consumed");

        /** Attempt delivery using an approval retry for the supplied role. */
        const deliver = (role: string) =>
          integrate(
            project,
            request,
            /** Retry approval with the role supplied for this delivery attempt. */
            function retryDeliveryApproval() {
              return approval.check(role);
            },
            verified,
          );

        const receipt = await database().runPromise(deliver("implementer"));

        expectApprovedRevisionIntegrated(receipt, {
          status: "integrated",
          operationId: consumed.operationId,
          revision,
        });

        await reconnect();

        expectOriginalReceipt(await database().runPromise(deliver("implementer")), receipt);

        const denied = await database().runPromise(Effect.flip(deliver("reviewer")));

        expectReviewerDenied(denied._tag, "DeliveryDenied");

        expectSingleDeliveryAdvance(
          await git(root, "reflog", "show", "--format=%H", "delivery"),
          `${revision}\n${base}\n`,
        );
      },
    );

    /** The initial delivery request enters the pending approval state. */
    function expectPendingApproval(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The approver's acceptance consumes the pending delivery approval. */
    function expectConsumedApproval(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /** The receipt confirms integration of the proposed revision under the consumed operation ID. */
    function expectApprovedRevisionIntegrated(
      observed: Effect.Success<ReturnType<typeof integrate>>,
      expected: object,
    ) {
      expect(observed).toMatchObject(expected);
    }

    /** The implementer receives the original receipt after reconnecting to PostgreSQL. */
    function expectOriginalReceipt(
      observed: Effect.Success<ReturnType<typeof integrate>>,
      expected: Effect.Success<ReturnType<typeof integrate>>,
    ) {
      expect(observed).toEqual(expected);
    }

    /** The reviewer receives a delivery denial instead of the existing receipt. */
    function expectReviewerDenied(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /** The delivery reflog lists only the proposed revision followed by the base. */
    function expectSingleDeliveryAdvance(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }
  },
);
