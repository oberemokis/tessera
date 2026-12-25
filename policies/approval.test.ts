import { expect, it } from "@effect/vitest";
import { Effect, Result, type Exit } from "effect";
import { decodeHostIntent } from "../core/host-operation.ts";
import {
  type Approval,
  approvesIntent,
  decodeApproval,
  decodeAuthority,
  type Facts,
  guard,
  invalidation,
  permitted,
  type Stored,
} from "./approval.ts";

const operator = {
  actorId: "ACTOR-operator",
  projectId: "PROJECT-a",
  role: "operator",
} as const;

const approver = {
  actorId: "ACTOR-approver",
  projectId: "PROJECT-a",
  role: "approver",
} as const;

const scope = {
  projectId: "PROJECT-a",
  requestId: "REQUEST-1",
  approvalId: "APPROVAL-1",
  actorId: operator.actorId,
  approverId: approver.actorId,
  action: "repository.write",
  stageId: "STAGE-publish",
  environment: "preview",
  target: "repo-a",
  candidate: "revision-a",
  policy: "policy-v1",
  inputDigest: "a".repeat(64),
  expiresAt: 1000,
};

const access = {
  actorId: operator.actorId,
  projectId: "PROJECT-a",
  resource: {
    projectId: "PROJECT-a",
    target: "repo-a",
  },
  action: "repository.write",
  stageId: "STAGE-publish",
  environment: "preview",
  lineage: [
    {
      actorId: operator.actorId,
      projectId: "PROJECT-a",
      stageId: "STAGE-publish",
      environment: "preview",
      target: "repo-a",
      role: "implementer",
    },
  ],
  tools: ["repository.write"],
};

const pending: Stored = {
  status: "pending",
  matches: true,
  operation_id: null,
};

/** Decode one event for the default scope, optionally changed by the scenario. */
function approvalOf(event: Approval["event"], changes: object = {}) {
  return decodeApproval({
    event,
    scope: {
      ...scope,
      ...changes,
    },
  });
}

/** Decode trusted facts whose current plan and access match the default scope. */
function factsOf(
  caller: Facts["caller"] | typeof operator | typeof approver,
  changes: object = {},
) {
  return decodeAuthority({
    caller,
    live: scope,
    access,
    ...changes,
  });
}

it.effect.each<[string, Approval["event"], object, typeof operator | typeof approver, boolean]>([
  ["the assigned approver approves", "approve", {}, approver, true],
  ["the original operator cancels", "cancel", {}, operator, true],
  [
    "the submitted scope names another project",
    "cancel",
    {
      projectId: "PROJECT-b",
    },
    operator,
    false,
  ],
  [
    "the frozen scope assigned another approver",
    "approve",
    {
      approverId: "ACTOR-former",
    },
    approver,
    false,
  ],
  [
    "another operator owns the request",
    "cancel",
    {
      actorId: "ACTOR-other",
    },
    operator,
    false,
  ],
  ["the original operator overrides", "override", {}, operator, false],
  ["the assigned approver overrides", "override", {}, approver, false],
])(
  "permission follows the frozen and current assignment: %s",
  /** Judge one caller and event against otherwise matching facts. */
  function judgePermission([, event, changes, caller, expected]) {
    return Effect.gen(
      /** Decode both sides as the ledger does before asking the policy. */
      function* decodeAndJudge() {
        const allowed = permitted(yield* approvalOf(event, changes), yield* factsOf(caller));

        expectPermission(allowed, expected);
      },
    );
  },
);

/** The policy admits only the caller and event that both scopes allow. */
function expectPermission(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.effect(
  "a request with an existing record conflicts instead of starting over",
  /** An approval ID holds one request, even when the repeated scope is identical. */
  function rejectRepeatedRequest() {
    return Effect.gen(
      /** Submit the same request without a record and then against a pending one. */
      function* repeatRequest() {
        const request = yield* approvalOf("request");

        const facts = yield* factsOf(operator);

        expectGuard(guard(request, facts, undefined), undefined);

        expectGuard(guard(request, facts, pending), "conflict");
      },
    );
  },
);

/** The guard names the first obstacle, or none for an acceptable event. */
function expectGuard(observed: unknown, expected: unknown) {
  expect(observed).toBe(expected);
}

it.effect.each<[string, Approval["event"], object, boolean, unknown]>([
  ["a current grant still covers the retry", "retry", {}, false, undefined],
  ["an expired approval cannot be retried", "retry", {}, true, "expired"],
  ["an expired request can still be cancelled", "cancel", {}, true, undefined],
  ["an expired request can still be rejected", "reject", {}, true, undefined],
  [
    "the actor now works at another stage",
    "retry",
    {
      stageId: "STAGE-review",
    },
    false,
    "invalid",
  ],
  [
    "the actor now works in another environment",
    "retry",
    {
      environment: "production",
    },
    false,
    "invalid",
  ],
])(
  "current facts can invalidate an approval: %s",
  /** Change only the live access context, so the scope itself stays current. */
  function judgeInvalidation([, event, context, expired, expected]) {
    return Effect.gen(
      /** Resolve access whose own grant always matches its changed context. */
      function* resolveChangedAccess() {
        const [grant] = access.lineage;

        const facts = yield* factsOf(event === "reject" ? approver : operator, {
          access: {
            ...access,
            ...context,
            lineage: [
              {
                ...grant,
                ...context,
              },
            ],
          },
        });

        expectInvalidation(yield* invalidation(yield* approvalOf(event), facts, expired), expected);
      },
    );
  },
);

/** The approval ends for exactly this reason, or remains valid. */
function expectInvalidation(observed: unknown, expected: unknown) {
  expect(observed).toBe(expected);
}

it.effect(
  "unknown fields never pass as part of a command or its authority",
  /** A misspelled or injected field fails decoding instead of being dropped silently. */
  function rejectExcessFields() {
    return Effect.gen(
      /** Add one field to an otherwise valid command and to otherwise valid facts. */
      function* addUnknownFields() {
        const command = decodeApproval({
          event: "request",
          scope,
          approved: true,
        });

        const authority = factsOf(operator, {
          approved: true,
        });

        expectDecodingFailure(yield* Effect.exit(command), "Failure");

        expectDecodingFailure(yield* Effect.exit(authority), "Failure");
      },
    );
  },
);

/** Decoding fails before any policy can run. */
function expectDecodingFailure(observed: Exit.Exit<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

const destination = {
  version: 1,
  binding: {
    stage: "STAGE-publish",
    contract: {
      id: "repository-host",
      version: "1",
    },
    adapter: "forge",
    origin: {
      _tag: "stage",
      from: ["default.jsonc"],
    },
    required: [],
    optional: [],
    gaps: [],
    settings: "c".repeat(64),
  },
  projectId: "PROJECT-a",
  action: "repository.read",
  alias: scope.target,
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: null,
  repositoryId: "101",
  principalId: "11",
};

/** Decode the write that the default scope approves. */
function approvedWrite() {
  return Result.getOrThrow(
    decodeHostIntent({
      projectId: scope.projectId,
      actorId: scope.actorId,
      requestId: scope.requestId,
      runId: "RUN-a",
      action: "ref.update",
      source: {
        ...destination,
        alias: "repo-source",
        repositoryId: "103",
      },
      sourceRevision: "rev-source",
      destination,
      locator: "refs/heads/main",
      expected: "rev-old",
      candidate: scope.candidate,
      payloadDigest: "b".repeat(64),
    }),
  );
}

it.effect.each<[string, object]>([
  [
    "another action",
    {
      action: "repository.read",
    },
  ],
  [
    "the start of an execution",
    {
      action: "execution.start",
    },
  ],
  [
    "another project",
    {
      projectId: "PROJECT-b",
    },
  ],
  [
    "another actor",
    {
      actorId: "ACTOR-other",
    },
  ],
  [
    "another request",
    {
      requestId: "REQUEST-2",
    },
  ],
  [
    "another candidate",
    {
      candidate: "revision-b",
    },
  ],
  [
    "another input digest",
    {
      inputDigest: "d".repeat(64),
    },
  ],
  [
    "another target",
    {
      target: "repo-b",
    },
  ],
  [
    "the source repository as its target",
    {
      target: "repo-source",
    },
  ],
])(
  "an approval of exactly the write does not extend to %s",
  /** The exact scope covers the write, and the one difference does not. */
  function refuseOtherScope([, changes]) {
    return Effect.gen(
      /** Decode both scopes as the ledger does before asking the policy. */
      function* compareScopes() {
        const exact = yield* approvalOf("approve");

        const other = yield* approvalOf("approve", changes);

        const intent = approvedWrite();

        expectCoverage(approvesIntent(exact.scope, intent, scope.inputDigest), true);

        expectCoverage(approvesIntent(other.scope, intent, scope.inputDigest), false);
      },
    );
  },
);

/** The approval covers the write, or it does not. */
function expectCoverage(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Decode the start of a workflow that the default scope can name. */
function approvedStart() {
  return Result.getOrThrow(
    decodeHostIntent({
      projectId: scope.projectId,
      actorId: scope.actorId,
      requestId: scope.requestId,
      runId: "RUN-a",
      action: "ci.run",
      source: destination,
      sourceRevision: scope.candidate,
      destination,
      locator: "ci/workflow/7001",
      expected: null,
      candidate: scope.candidate,
      payloadDigest: "b".repeat(64),
    }),
  );
}

it.effect.each<[string]>([["repository.write"], ["execution.start"], ["ci.retry"], ["ci.cancel"]])(
  "an approval of %s does not start a workflow",
  /** Only the approval of the identical action covers a CI start. */
  function refuseOtherActionForStart([action]) {
    return Effect.gen(
      /** Compare the approval of the start with the approval of another action. */
      function* compareActions() {
        const exact = yield* approvalOf("approve", {
          action: "ci.run",
        });

        const other = yield* approvalOf("approve", {
          action,
        });

        const intent = approvedStart();

        expectCoverage(approvesIntent(exact.scope, intent, scope.inputDigest), true);

        expectCoverage(approvesIntent(other.scope, intent, scope.inputDigest), false);
      },
    );
  },
);

/** Decode the merge of a change that the default scope can name. */
function approvedMerge() {
  return Result.getOrThrow(
    decodeHostIntent({
      projectId: scope.projectId,
      actorId: scope.actorId,
      requestId: scope.requestId,
      runId: "RUN-a",
      action: "change.merge",
      source: destination,
      sourceRevision: scope.candidate,
      destination,
      locator: "change/7/merge",
      expected: "rev-tip",
      candidate: scope.candidate,
      payloadDigest: "b".repeat(64),
    }),
  );
}

// An approval cannot name "review.open" or "review.update"; those writes use "repository.write".
it.effect.each<[string]>([
  ["repository.write"],
  ["repository.read"],
  ["execution.start"],
  ["ci.run"],
  ["ci.retry"],
  ["ci.cancel"],
])(
  "an approval of %s does not merge a change",
  /** Only the approval of the identical action covers a merge. */
  function refuseOtherActionForMerge([action]) {
    return Effect.gen(
      /** Compare the approval of the merge with the approval of another action. */
      function* compareActions() {
        const exact = yield* approvalOf("approve", {
          action: "change.merge",
        });

        const other = yield* approvalOf("approve", {
          action,
        });

        const intent = approvedMerge();

        expectCoverage(approvesIntent(exact.scope, intent, scope.inputDigest), true);

        expectCoverage(approvesIntent(other.scope, intent, scope.inputDigest), false);
      },
    );
  },
);

it.effect.each<[string, string]>([
  ["ref.update", "repository.write"],
  ["review.open", "repository.write"],
  ["review.update", "repository.write"],
  ["ci.run", "ci.run"],
  ["ci.retry", "ci.retry"],
  ["ci.cancel", "ci.cancel"],
])(
  "an approval of a merge does not cover %s",
  /** The approval of a merge stands for no other write. */
  function refuseMergeForOtherWrite([action, covering]) {
    return Effect.gen(
      /** Compare the approval that covers the write with the approval of the merge. */
      function* compareApprovals() {
        const own = yield* approvalOf("approve", {
          action: covering,
        });

        const merge = yield* approvalOf("approve", {
          action: "change.merge",
        });

        const intent = {
          ...approvedWrite(),
          action,
        };

        expectCoverage(approvesIntent(own.scope, intent, scope.inputDigest), true);

        expectCoverage(approvesIntent(merge.scope, intent, scope.inputDigest), false);
      },
    );
  },
);

it.effect(
  "an approval of a CI start does not cover a repository write",
  /** A write of another action still needs the approval of a repository write. */
  function refuseStartForWrite() {
    return Effect.gen(
      /** Compare both approvals against the ref update. */
      function* compareWriteApprovals() {
        const write = yield* approvalOf("approve");

        const start = yield* approvalOf("approve", {
          action: "ci.run",
        });

        const intent = approvedWrite();

        expectCoverage(approvesIntent(write.scope, intent, scope.inputDigest), true);

        expectCoverage(approvesIntent(start.scope, intent, scope.inputDigest), false);
      },
    );
  },
);
