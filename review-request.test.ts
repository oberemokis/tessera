import { Effect, Exit, Result, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { Blocked } from "./core/guided.ts";
import { HostDenied } from "./core/host-operation.ts";
import type { Visibility } from "./core/readers.ts";
import type { RepositoryBinding } from "./core/repository.ts";
import type { ReviewReason, ReviewReceipt, ReviewChange } from "./core/review-request.ts";
import { jsonDigest } from "./digest.ts";
import {
  checkThenChange,
  denyThenChange,
  confirmThenWait,
  countingStore,
  failedChecks,
  revokingStore,
  storeAfterMark,
  storeAfterReadChecks,
  storeCheckedBy,
  type LastCheck,
} from "./last-check-fixture.ts";
import { expectPublishedOnce, expectUnsentRefusal } from "./host-outcome-fixture.ts";
import { deliverWrite, type HostWrite } from "./orchestration/host-delivery.ts";
import {
  previewReviewRequest,
  publishReviewRequest,
  reviewPlan,
  type OpenRequest,
  type ReviewRequest,
  type ReviewRoute,
  type ReviewServices,
  type UpdateRequest,
} from "./orchestration/review-request.ts";
import type { HostFailure } from "./orchestration/host-operation.ts";
import {
  approveWrite,
  callerSteppingBeforeFacts,
  callerOnceAt,
  ownerServices,
  projectId,
  replaceDecisions,
  savedBinding,
  withdrawDecision,
  withdrawDecisionAndReadAccess,
  type OwnerAuthority,
  type OwnerFacts,
} from "./owner-fixture.ts";
import { AccessDenied } from "./policies/access.ts";
import {
  markerOf,
  reviewVersion,
  splitMarker,
  type ReviewOpening,
} from "./policies/review-request.ts";
import {
  readersWereReadLast,
  readsRepositoryAt,
  repositoryServers,
  routes as hostRoutes,
  samplePath,
  success,
  syntheticToken,
  firstSite,
  secondSite,
  type ReceivedRequest,
} from "./runtime/repository-host-fixture.ts";
import {
  addressFlaws,
  reviewFork,
  reviewHost,
  reviewSibling,
  reviewTarget,
  shownReview,
  type HostForm,
  type WriteMode,
} from "./runtime/review-request-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { type DatabaseFixture, deniedEntries, postgresSuite } from "./state/postgres-fixture.ts";
import { hostOperationStore } from "./state/postgres-host-operations.ts";
import { readReviewReceipts, recordReview } from "./state/postgres-review-requests.ts";

const head = "a".repeat(40);

const base = "b".repeat(40);

const moved = "e".repeat(40);

const title = "Add the journal";

const body = "First line\nSecond line";

/** Withdraw the decisions of a call and end the read access to its target. */
const withdrawTargetDecisionAndAccess = withdrawDecisionAndReadAccess(reviewTarget.alias);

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

/** Build a host with a fork branch ahead of the target and save the bindings of both. */
async function openWorld(form: HostForm = "github") {
  const servers = await openServers();

  const { forge, host, provider } = reviewHost(servers, form);

  forge.setBranch(reviewFork, "feature", head);

  forge.setBranch(reviewTarget, "main", base);

  const facts: OwnerFacts = {
    role: "implementer",
    readable: new Set([reviewTarget.alias, reviewFork.alias, reviewSibling.alias]),
  };

  const destination = await savedBinding(host, facts, {
    alias: reviewTarget.alias,
  });

  const source = await savedBinding(host, facts, {
    alias: reviewFork.alias,
  });

  return {
    servers,
    forge,
    host,
    provider,
    facts,
    destination,
    source,
  };
}

/** Receive the host and the bindings of one test. */
type World = Awaited<ReturnType<typeof openWorld>>;

/** Record the decision for the target repository and its account, with parts of it replaced. */
function routeTo(
  { destination, provider }: Pick<World, "destination" | "provider">,
  changes: Partial<ReviewRoute> = {},
): ReviewRoute {
  return {
    projectId,
    adapter: destination.binding.adapter,
    apiRoot: destination.apiRoot,
    repositoryId: destination.repositoryId,
    principalId: destination.principalId,
    provider,
    ...changes,
  };
}

/** Ask to open the review of the fork, with parts of the opening or the command replaced. */
function openRequest(
  { source, destination }: World,
  changes: Partial<ReviewOpening> = {},
  command: Partial<OpenRequest> = {},
): OpenRequest {
  return {
    projectId,
    actorId: "ACTOR-owner",
    requestId: "REQUEST-open",
    runId: "RUN-a",
    source,
    destination,
    visibility: "private",
    kind: "open",
    opening: {
      title,
      body,
      source: {
        ref: "feature",
        revision: head,
      },
      target: {
        ref: "main",
        revision: base,
      },
      draft: true,
      head: "ref",
      ...changes,
    },
    ...command,
  };
}

/** Read one stored review of the host. */
function reviewOf({ forge }: World, number: number) {
  /** Compare the number. */
  function isWanted(review: ReturnType<typeof forge.reviews>[number]) {
    return review.number === number;
  }

  const found = forge.reviews().find(isWanted);

  if (!found) {
    throw Error("The host has no such review");
  }

  return found;
}

/** Open the review that a change is approved for. It is the first one, with number 21. */
function seedReview({ forge }: World) {
  return forge.open({
    title,
    body,
  });
}

/** Ask to change review 21 as the host shows it now. */
async function updateRequest(world: World, change: ReviewChange): Promise<UpdateRequest> {
  const destination = await savedBinding(world.host, world.facts, {
    alias: reviewTarget.alias,
    change: 21,
  });

  const shown = shownReview(world.servers.first.origin, reviewOf(world, 21));

  return {
    projectId,
    actorId: "ACTOR-owner",
    requestId: "REQUEST-update",
    runId: "RUN-a",
    source: world.source,
    destination,
    visibility: "private",
    kind: "update",
    targetRef: "main",
    version: reviewVersion(shown),
    change,
  };
}

/** Supply the real store and the present facts, with some services replaced. */
function servicesFor(
  world: World,
  authority: OwnerAuthority,
  changes: Partial<ReviewServices> = {},
): ReviewServices {
  return {
    ...ownerServices(world.facts, authority),
    host: world.host,
    routes: [routeTo(world)],
    record: recordReview,
    ...changes,
  };
}

/** Receive the end of one call as a comparable value. */
type Answer =
  /** The call returns a receipt. */
  | ReviewReceipt
  /** The call is denied. */
  | {
      /** Name the reason of the denial. */
      readonly denied: HostDenied["reason"];
    }
  /** The call fails for another expected reason. */
  | {
      /** Supply the failure as the caller receives it. */
      readonly failed: Exclude<HostFailure, HostDenied>;
    };

/** Turn the result of a call into an answer. */
function answerOf(result: Result.Result<ReviewReceipt, HostFailure>): Answer {
  if (Result.isSuccess(result)) {
    return result.success;
  }

  if (result.failure instanceof HostDenied) {
    return {
      denied: result.failure.reason,
    };
  }

  return {
    failed: result.failure,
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
function expectWithout(text: string, secrets: readonly string[]) {
  for (const secret of secrets) {
    expect(text).not.toContain(secret);
  }
}

/** Require more entries than before. */
function expectMore(observed: number, before: number) {
  expect(observed).toBeGreaterThan(before);
}

/** Match a SHA-256 digest whose value the host state decides. */
function expectDigest(): unknown {
  return expect.stringMatching(/^[0-9a-f]{64}$/u);
}

/** Detect a read of the source branch of the fork. */
function readsSourceBranch({ path }: ReceivedRequest) {
  return path.endsWith("/branches/feature");
}

/** Give the reads of the source branch that have arrived at the first server. */
function sourceBranchReads({ servers }: World) {
  return servers.first.requests().filter(readsSourceBranch);
}

/** Write the body as the host must hold it after an operation wrote it. */
function markedBody(text: string, operationId: string) {
  return `${text}\n\n<!-- tessera-operation:${markerOf(operationId)} -->`;
}

/** Identify both repositories as every receipt does. */
function repositoriesOf({ source, destination }: World) {
  return {
    source: {
      apiRoot: source.apiRoot,
      repositoryId: "102",
    },
    destination: {
      apiRoot: destination.apiRoot,
      repositoryId: "101",
    },
  };
}

/** Describe review 21 as a receipt observes it. */
function observedReview({ servers }: World, changes: object = {}) {
  return {
    id: "9021",
    number: 21,
    url: `${servers.first.origin}/${samplePath.join("/")}/reviews/21`,
    state: "open",
    draft: true,
    sourceRef: "feature",
    targetRef: "main",
    head,
    version: expectDigest(),
    ...changes,
  };
}

/** Name both wire formats. */
const forms: readonly {
  /** Select the wire format. */
  readonly form: HostForm;
}[] = [
  {
    form: "github",
  },
  {
    form: "gitlab",
  },
];

/** Describe how one cause stops a write before it is sent. */
type Cause = {
  /** Remove the cause. */
  readonly remove: () => void;
};

/** Select one of the two writes of a review. */
type WriteKind =
  /** Open a review. */
  | "open"
  /** Change a review. */
  | "update";

/** Describe one cause against an approved write. */
type RefusalCase = {
  /** Name the cause in the title. */
  readonly cause: string;

  /** Name the reported reason. */
  readonly reason: ReviewReason;

  /** Select the write that is approved. */
  readonly kind: WriteKind;

  /** Introduce the cause after the approval. */
  readonly arrange: (world: World) => Cause;
};

/** Move or delete one branch and restore it later. */
function replaceBranch(
  { forge }: World,
  site: typeof reviewFork,
  ref: string,
  commit: string | null,
): Cause {
  const original = site === reviewFork ? head : base;

  forge.setBranch(site, ref, commit);

  /** Put the branch back. */
  function remove() {
    forge.setBranch(site, ref, original);
  }

  return {
    remove,
  };
}

/** Push another commit to the source. */
function moveSource(world: World) {
  return replaceBranch(world, reviewFork, "feature", moved);
}

/** Delete the source branch. */
function deleteSource(world: World) {
  return replaceBranch(world, reviewFork, "feature", null);
}

/** Push another commit to the target. */
function moveTarget(world: World) {
  return replaceBranch(world, reviewTarget, "main", moved);
}

/** Open reviews of the same pair and close them later. */
function openSamePair({ forge }: World, count: number): Cause {
  const numbers = Array.from(
    {
      length: count,
    },
    /** Open one review. */
    function openOne() {
      return forge.open();
    },
  );

  /** Close the opened reviews. */
  function remove() {
    for (const number of numbers) {
      forge.change(number, {
        state: "closed",
      });
    }
  }

  return {
    remove,
  };
}

/** Open one review of the same pair. */
function openOneDuplicate(world: World) {
  return openSamePair(world, 1);
}

/** Open two reviews of the same pair. */
function openTwoDuplicates(world: World) {
  return openSamePair(world, 2);
}

/** Change review 21 and restore it later. */
function alterReview(world: World, changes: Parameters<World["forge"]["change"]>[1]): Cause {
  const original = reviewOf(world, 21);

  world.forge.change(21, changes);

  /** Put the stored review back. */
  function remove() {
    world.forge.change(21, original);
  }

  return {
    remove,
  };
}

/** Close the selected review. */
function closeReview(world: World) {
  return alterReview(world, {
    state: "closed",
  });
}

/** Merge the selected review. */
function mergeReview(world: World) {
  return alterReview(world, {
    state: "merged",
  });
}

/** Point the selected review at another branch. */
function retargetReview(world: World) {
  world.forge.setBranch(reviewTarget, "release", base);

  return alterReview(world, {
    targetRef: "release",
  });
}

/** Edit the title as a person would. */
function editTitle(world: World) {
  return alterReview(world, {
    title: "Edited by a person",
  });
}

/** Give the selected review another author. */
function changeAuthor(world: World) {
  return alterReview(world, {
    authorId: "99",
  });
}

const refusalCases: readonly RefusalCase[] = [
  {
    cause: "a moved source",
    reason: "head-moved",
    kind: "open",
    arrange: moveSource,
  },
  {
    cause: "a deleted source",
    reason: "head-moved",
    kind: "open",
    arrange: deleteSource,
  },
  {
    cause: "a moved target",
    reason: "target-moved",
    kind: "open",
    arrange: moveTarget,
  },
  {
    cause: "one open review of the pair",
    reason: "exists",
    kind: "open",
    arrange: openOneDuplicate,
  },
  {
    cause: "two open reviews of the pair",
    reason: "ambiguous",
    kind: "open",
    arrange: openTwoDuplicates,
  },
  {
    cause: "a closed review",
    reason: "closed",
    kind: "update",
    arrange: closeReview,
  },
  {
    cause: "a merged review",
    reason: "closed",
    kind: "update",
    arrange: mergeReview,
  },
  {
    cause: "another target",
    reason: "retargeted",
    kind: "update",
    arrange: retargetReview,
  },
  {
    cause: "a title that a person edited",
    reason: "changed",
    kind: "update",
    arrange: editTitle,
  },
  {
    cause: "another author",
    reason: "foreign",
    kind: "update",
    arrange: changeAuthor,
  },
];

/** Ask for the write that a refusal case approves. */
async function commandFor(world: World, kind: RefusalCase["kind"]): Promise<ReviewRequest> {
  if (kind === "open") {
    return openRequest(world);
  }

  seedReview(world);

  return updateRequest(world, {
    field: "body",
    value: "Other line",
  });
}

/** Register the tests of reviews against a real journal. */
function testReviewRequests({ database, reconnect }: DatabaseFixture) {
  /** Create the tables of the test. */
  async function prepare() {
    await database().runPromise(migrate);
  }

  beforeEach(prepare);

  /** Ask for an approval of the planned write and consume it. */
  function approve(request: ReviewRequest) {
    const { intent } = Result.getOrThrow(reviewPlan(request));

    return approveWrite(database, intent);
  }

  /** Publish under a consumed approval and receive the end of the call as a value. */
  function publish(
    world: World,
    request: ReviewRequest,
    authority: OwnerAuthority,
    changes: Partial<ReviewServices> = {},
  ) {
    const call = publishReviewRequest(request, authority, servicesFor(world, authority, changes));

    return database().runPromise(Effect.map(Effect.result(call), answerOf));
  }

  /** Preview a write and receive the preview or the failure as a value. */
  function preview(
    world: World,
    request: ReviewRequest,
    authority: OwnerAuthority,
    changes: Partial<ReviewServices> = {},
  ) {
    const call = previewReviewRequest(request, servicesFor(world, authority, changes));

    return database().runPromise(Effect.result(call));
  }

  /** Read every row of one query. */
  async function rowsOf(
    table:
      /** Read the operations. */
      | "tessera_host_operations"
      /** Read the audit. */
      | "tessera_audit"
      /** Read the approvals. */
      | "tessera_approvals"
      /** Read the receipts. */
      | "tessera_review_requests",
  ) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(sql`select * from ${sql(table)}`);
  }

  /** Turn the row counters of PostgreSQL into text that JSON accepts. */
  function jsonValue(_key: string, value: unknown) {
    return typeof value === "bigint" ? String(value) : value;
  }

  /** Read every row of the four tables that a review can write. */
  async function storedText() {
    const rows = [
      await rowsOf("tessera_host_operations"),
      await rowsOf("tessera_audit"),
      await rowsOf("tessera_approvals"),
      await rowsOf("tessera_review_requests"),
    ];

    return JSON.stringify(rows, jsonValue);
  }

  /** Read the receipts of the run without their origin. */
  async function storedReceipts() {
    const stored = await database().runPromise(readReviewReceipts(projectId, "RUN-a"));

    /** Keep what the call learned. */
    function receiptOf({ receipt }: (typeof stored)[number]) {
      return receipt;
    }

    return stored.map(receiptOf);
  }

  /** Name each provider with both draft states. */
  const openCases: readonly {
    /** Select the wire format. */
    readonly form: HostForm;

    /** Say whether the review starts as a draft. */
    readonly draft: boolean;
  }[] = [
    {
      form: "github",
      draft: true,
    },
    {
      form: "github",
      draft: false,
    },
    {
      form: "gitlab",
      draft: true,
    },
    {
      form: "gitlab",
      draft: false,
    },
  ];

  test.each(openCases)(
    "opens a review on $form with draft $draft",
    /** Compare the receipt and the review with written ones. */
    async function openReview({ form, draft }) {
      const world = await openWorld(form);

      const request = openRequest(world, {
        draft,
      });

      const authority = await approve(request);

      expectEqual(await publish(world, request, authority), {
        kind: "open",
        result: "published",
        reason: null,
        operationId: authority.grant,
        ...repositoriesOf(world),
        approved: {
          source: head,
          target: base,
        },
        effect: {
          effectId: "9021/21",
          revision: `${head}:${base}`,
        },
        observed: {
          review: observedReview(world, {
            draft,
          }),
          tips: {
            source: head,
            target: base,
          },
          stale: [],
          others: [],
        },
      });

      expectEqual(world.forge.writes().length, 1);

      expectFields(reviewOf(world, 21), {
        title,
        sourceRepositoryId: "102",
        sourceRef: "feature",
        targetRef: "main",
        head,
        draft,
      });

      expectEqual(splitMarker(reviewOf(world, 21).body), {
        body,
        marker: markerOf(authority.grant),
      });
    },
  );

  /** Describe one change of one text on one provider. */
  const changeCases: readonly {
    /** Select the wire format. */
    readonly form: HostForm;

    /** Select the changed field. */
    readonly field: "title" | "body";

    /** Supply the new text. */
    readonly value: string;

    /** Name the field of the write on the wire. */
    readonly wire: string;

    /** Write the field as the wire carries it, for an operation. */
    readonly sent: (operationId: string) => string;
  }[] = [
    {
      form: "github",
      field: "title",
      value: "Keep the journal",
      wire: "title",
      /** A draft of GitHub keeps its title. */
      sent: () => "Keep the journal",
    },
    {
      form: "github",
      field: "body",
      value: "Other line",
      wire: "body",
      /** A body carries its marker. */
      sent: (operationId) => markedBody("Other line", operationId),
    },
    {
      form: "gitlab",
      field: "body",
      value: "Other line",
      wire: "description",
      /** A body carries its marker. */
      sent: (operationId) => markedBody("Other line", operationId),
    },
  ];

  test.each(changeCases)(
    "changes only the $field on $form",
    /** A person marks the review as a draft and keeps the other text. */
    async function changeText({ form, field, value, wire, sent }) {
      const world = await openWorld(form);

      seedReview(world);

      world.forge.change(21, {
        draft: true,
      });

      const request = await updateRequest(world, {
        field,
        value,
      });

      const authority = await approve(request);

      const text = {
        title,
        body,
        [field]: field === "body" ? sent(authority.grant) : value,
      };

      const version = jsonDigest([
        "9021",
        21,
        text.title,
        text.body,
        true,
        "open",
        "102",
        "feature",
        "101",
        "main",
      ]);

      expectEqual(await publish(world, request, authority), {
        kind: "update",
        result: "published",
        reason: null,
        operationId: authority.grant,
        ...repositoriesOf(world),
        approved: null,
        effect: {
          effectId: "9021/21",
          revision: version,
        },
        observed: {
          review: observedReview(world, {
            version,
          }),
          tips: {
            source: head,
            target: base,
          },
          stale: [],
          others: [],
        },
      });

      /** Read the body of a write. */
      function parsed({ body: written }: ReturnType<World["forge"]["writes"]>[number]) {
        const decoded: unknown = JSON.parse(written);

        return decoded;
      }

      expectEqual(world.forge.writes().map(parsed), [
        {
          [wire]: sent(authority.grant),
        },
      ]);

      expectFields(reviewOf(world, 21), {
        ...text,
        draft: true,
      });
    },
  );

  test.each(refusalCases)(
    "sends nothing for $cause",
    /** Repeat the command after the cause is gone. */
    async function refuseBeforeWrite({ reason, kind, arrange }) {
      const world = await openWorld();

      const request = await commandFor(world, kind);

      const authority = await approve(request);

      const cause = arrange(world);

      const before = world.forge.reviews();

      const returned = await publish(world, request, authority);

      const rows = await rowsOf("tessera_host_operations");

      expectUnsentRefusal(world.forge.writes(), returned, rows, reason);

      expectFields(returned, {
        kind,
        effect: null,
      });

      expectEqual(world.forge.reviews(), before);

      cause.remove();

      expectFields(await publish(world, request, authority), {
        result: "refused",
        reason: null,
        operationId: null,
        effect: null,
      });

      expectEqual(world.forge.writes(), []);
    },
  );

  test(
    "uses nothing up when the route has no recorded decision",
    /** The same command and approval then publish through the enabled route. */
    async function keepApprovalWithoutRoute() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const before = world.servers.first.requests().length;

      expectFields(
        await publish(world, request, authority, {
          routes: [],
        }),
        {
          result: "refused",
          reason: "disabled",
          operationId: null,
          approved: null,
          effect: null,
          observed: null,
        },
      );

      expectEqual(await rowsOf("tessera_host_operations"), []);

      expectEqual(await rowsOf("tessera_review_requests"), []);

      expectEqual(world.forge.writes(), []);

      expectEqual(world.servers.first.requests().length, before);

      expectFields(await publish(world, request, authority), {
        result: "published",
        operationId: authority.grant,
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  /** Name one part of a decision that belongs to another target. */
  const otherDecisions: readonly {
    /** Name the part in the title. */
    readonly part: string;

    /** Replace the part. */
    readonly changes: Partial<ReviewRoute>;
  }[] = [
    {
      part: "project",
      changes: {
        projectId: "PROJECT-other",
      },
    },
    {
      part: "installation",
      changes: {
        adapter: secondSite.instance,
      },
    },
    {
      part: "host address",
      changes: {
        apiRoot: "https://other.example/api",
      },
    },
    {
      part: "repository",
      changes: {
        repositoryId: reviewSibling.repositoryId,
      },
    },
    {
      part: "account",
      changes: {
        principalId: "999",
      },
    },
  ];

  test.each(otherDecisions)(
    "refuses a write whose recorded decision names another $part",
    /** The decision for the exact target is the control. */
    async function refuseOtherDecision({ changes }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const other = routeTo(world, changes);

      expectFields(
        await publish(world, request, authority, {
          routes: [other],
        }),
        {
          result: "refused",
          reason: "disabled",
          operationId: null,
        },
      );

      expectEqual(world.forge.writes(), []);

      expectEqual(await rowsOf("tessera_host_operations"), []);

      expectFields(
        await publish(world, request, authority, {
          routes: [other, routeTo(world)],
        }),
        {
          result: "published",
          operationId: authority.grant,
        },
      );

      expectEqual(world.forge.writes().length, 1);
    },
  );

  /** Name the outcomes that an earlier write can leave. */
  const earlierWrites: readonly {
    /** Name the earlier write in the title. */
    readonly earlier: string;

    /** Select the answer of the host to the first write. */
    readonly mode: WriteMode;

    /** Name the result of both calls. */
    readonly result: ReviewReceipt["result"];
  }[] = [
    {
      earlier: "a dropped opening",
      mode: "drop",
      result: "uncertain",
    },
    {
      earlier: "an answered opening",
      mode: "answer",
      result: "published",
    },
  ];

  test.each(earlierWrites)(
    "keeps the outcome of $earlier when the route is disabled later",
    /** The stored operation answers before the route is judged. */
    async function keepEarlierOutcome({ mode, result }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const outcome = {
        result,
        operationId: result === "published" ? authority.grant : null,
      };

      world.forge.control(mode);

      expectFields(await publish(world, request, authority), outcome);

      world.forge.control("answer");

      expectFields(
        await publish(world, request, authority, {
          routes: [],
        }),
        outcome,
      );

      expectEqual(world.forge.writes().length, 1);
    },
  );

  /** Leave a closed review of the same pair. */
  function leaveClosedReview({ forge }: World) {
    forge.open({
      state: "closed",
    });
  }

  /** Leave an open review with the same title from the sibling repository. */
  function leaveSiblingReview({ forge }: World) {
    forge.setBranch(reviewSibling, "feature", head);

    forge.open({
      title,
      sourceRepositoryId: reviewSibling.repositoryId,
    });
  }

  /** Leave an open review with the same title to another target. */
  function leaveOtherTarget({ forge }: World) {
    forge.setBranch(reviewTarget, "release", base);

    forge.open({
      title,
      targetRef: "release",
    });
  }

  test.each([
    {
      other: "a closed review of the pair",
      arrange: leaveClosedReview,
    },
    {
      other: "a review from a sibling repository",
      arrange: leaveSiblingReview,
    },
    {
      other: "a review to another target",
      arrange: leaveOtherTarget,
    },
  ])(
    "opens beside $other",
    /** The other review is not a duplicate. */
    async function openBeside({ arrange }) {
      const world = await openWorld();

      arrange(world);

      const request = openRequest(world);

      const authority = await approve(request);

      expectFields(await publish(world, request, authority), {
        result: "published",
        observed: {
          review: {
            number: 22,
          },
          others: [],
        },
      });
    },
  );

  /** Say what each provider does with a source in a sibling repository. */
  const siblingCases: readonly {
    /** Select the wire format. */
    readonly form: HostForm;

    /** List the expected fields of the receipt. */
    readonly expected: object;

    /** Count the expected writes. */
    readonly writes: number;

    /** Count the expected rows of operations, and as many rows of receipts. */
    readonly rows: number;
  }[] = [
    {
      form: "github",
      expected: {
        result: "refused",
        reason: "source",
      },
      writes: 0,
      rows: 0,
    },
    {
      form: "gitlab",
      expected: {
        result: "published",
        reason: null,
      },
      writes: 1,
      rows: 1,
    },
  ];

  test.each(siblingCases)(
    "handles a source in a sibling repository on $form",
    /** Only GitLab can name a repository of the same owner as a source. */
    async function openFromSibling({ form, expected, writes, rows }) {
      const world = await openWorld(form);

      world.forge.setBranch(reviewSibling, "feature", head);

      const sibling: RepositoryBinding = await savedBinding(world.host, world.facts, {
        alias: reviewSibling.alias,
      });

      const request = openRequest(
        world,
        {},
        {
          source: sibling,
        },
      );

      const authority = await approve(request);

      expectFields(await publish(world, request, authority), expected);

      expectEqual(world.forge.writes().length, writes);

      expectEqual((await rowsOf("tessera_host_operations")).length, rows);

      expectEqual((await rowsOf("tessera_review_requests")).length, rows);
    },
  );

  test(
    "reports a rejected write as refused",
    /** The host answers with a validation error. */
    async function refuseRejected() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      world.forge.control("reject");

      expectFields(await publish(world, request, authority), {
        result: "refused",
        reason: "rejected",
        operationId: null,
      });

      expectEqual(world.forge.writes().length, 1);

      expectEqual(world.forge.reviews(), []);
    },
  );

  /** Name the answers that hide a carried out write. */
  const hiddenAnswers: readonly {
    /** Select the answer of the host. */
    readonly mode: WriteMode;
  }[] = [
    {
      mode: "lose",
    },
    {
      mode: "garble",
    },
  ];

  test.each(hiddenAnswers)(
    "finds the opened review after $mode and never writes again",
    /** Repeat the command before and after a restart. */
    async function findAfterAnswer({ mode }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      world.forge.control(mode);

      const published = {
        result: "published",
        operationId: authority.grant,
      };

      expectFields(await publish(world, request, authority), published);

      expectFields(await publish(world, request, authority), published);

      await reconnect();

      expectFields(await publish(world, request, authority), published);

      expectEqual(world.forge.writes().length, 1);

      expectEqual(world.forge.reviews().length, 1);
    },
  );

  test(
    "keeps a dropped write uncertain and never sends it again",
    /** The host answers again, and nothing is repeated. */
    async function keepDropped() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const uncertain = {
        result: "uncertain",
        operationId: null,
      };

      world.forge.control("drop");

      expectFields(await publish(world, request, authority), uncertain);

      world.forge.control("answer");

      expectFields(await publish(world, request, authority), uncertain);

      expectFields(await publish(world, request, authority), uncertain);

      expectEqual(world.forge.writes().length, 1);

      expectEqual(world.forge.reviews(), []);
    },
  );

  /** Say what a lost answer to each changed text leaves. */
  const lostChanges: readonly {
    /** Select the changed field. */
    readonly field: "title" | "body";

    /** Name the expected result. */
    readonly result: string;
  }[] = [
    {
      field: "body",
      result: "published",
    },
    {
      field: "title",
      result: "uncertain",
    },
  ];

  test.each(lostChanges)(
    "reports a lost answer to a changed $field as $result",
    /** Only a body carries the marker that attributes the change. */
    async function loseChange({ field, result }) {
      const world = await openWorld();

      seedReview(world);

      const request = await updateRequest(world, {
        field,
        value: "Keep the journal",
      });

      const authority = await approve(request);

      world.forge.control("lose");

      expectFields(await publish(world, request, authority), {
        result,
      });

      expectFields(await publish(world, request, authority), {
        result,
      });

      expectEqual(world.forge.writes().length, 1);

      expectEqual(splitMarker(reviewOf(world, 21)[field]).body, "Keep the journal");
    },
  );

  test(
    "keeps a lost opening uncertain and on record when the look for it has no credential",
    /** The credential disappears while the host carries out the write, and returns later. */
    async function keepRecordWithoutCredential() {
      const world = await openWorld();

      const credentials = new Map(world.host.credentials);

      const credential = credentials.get(firstSite.instance);

      if (!credential) {
        throw Error("The host has no credential for the installation");
      }

      const services: Partial<ReviewServices> = {
        host: {
          ...world.host,
          credentials,
        },
      };

      const request = openRequest(world);

      const authority = await approve(request);

      /** Remove the credential of the installation. */
      function removeCredential() {
        credentials.delete(firstSite.instance);
      }

      world.forge.control("lose");

      world.forge.onWrite(removeCredential);

      const lost = await publish(world, request, authority, services);

      expectEqual(lost, {
        kind: "open",
        result: "uncertain",
        reason: null,
        operationId: null,
        ...repositoriesOf(world),
        approved: {
          source: head,
          target: base,
        },
        effect: null,
        observed: null,
      });

      expectEqual(await storedReceipts(), [lost]);

      credentials.set(firstSite.instance, credential);

      const found = await publish(world, request, authority, services);

      expectFields(found, {
        result: "published",
        operationId: authority.grant,
      });

      expectEqual(world.forge.writes().length, 1);

      expectEqual(world.forge.reviews().length, 1);

      expectEqual(await storedReceipts(), [lost, found]);
    },
  );

  test(
    "fails the call but not the write when the journal is blocked once",
    /** The repeated command stores the receipt without a second write. */
    async function failUnrecorded() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const failure = new Blocked({
        reason: "Denied",
      });

      let failed = false;

      /** Store a receipt as the real journal does, except on the first attempt. */
      function record(...stored: Parameters<typeof recordReview>) {
        if (failed) {
          return recordReview(...stored);
        }

        failed = true;

        return Effect.fail(failure);
      }

      const services = {
        record,
      };

      expectEqual(await publish(world, request, authority, services), {
        failed: failure,
      });

      expectEqual(world.forge.writes().length, 1);

      expectEqual(world.forge.reviews().length, 1);

      expectEqual(await storedReceipts(), []);

      const repeated = await publish(world, request, authority, services);

      expectFields(repeated, {
        result: "published",
        operationId: authority.grant,
      });

      expectEqual(world.forge.writes().length, 1);

      expectEqual(await storedReceipts(), [repeated]);
    },
  );

  test(
    "hands the journal the returned receipt and the key of the request alone",
    /** The key holds no repository, title or body. */
    async function recordKeyAlone() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const handed: {
        /** Keep the key as it arrived. */
        readonly key: Parameters<typeof recordReview>[0];

        /** Keep the receipt as it arrived. */
        readonly receipt: ReviewReceipt;
      }[] = [];

      /** Keep the arguments, then store them in the real journal. */
      function record(...[key, receipt]: Parameters<typeof recordReview>) {
        handed.push({
          key,
          receipt,
        });

        return recordReview(key, receipt);
      }

      const returned = await publish(world, request, authority, {
        record,
      });

      expectFields(returned, {
        result: "published",
      });

      expectEqual(handed, [
        {
          key: {
            projectId,
            actorId: "ACTOR-owner",
            requestId: "REQUEST-open",
            runId: "RUN-a",
          },
          receipt: returned,
        },
      ]);
    },
  );

  /** Store the review without its marker. */
  function removeMarker({ forge }: World) {
    forge.distort({
      body,
    });
  }

  /** Store the review with another text. */
  function editText({ forge }: World) {
    forge.distort({
      title: "Edited by a person",
    });
  }

  /** Let a second review carry a copy of the marker. */
  function copyMarker({ forge }: World, operationId: string) {
    /** Open the copy before the approved write is carried out. */
    function openCopy() {
      forge.open({
        title,
        body: markedBody(body, operationId),
        draft: true,
      });
    }

    forge.onWrite(openCopy);
  }

  /** Name what disturbs the result of a lost opening. */
  const disturbances: readonly {
    /** Name the disturbance in the title. */
    readonly disturbance: string;

    /** Introduce the disturbance before the write. */
    readonly arrange: (world: World, operationId: string) => void;
  }[] = [
    {
      disturbance: "a removed marker",
      arrange: removeMarker,
    },
    {
      disturbance: "an edited title",
      arrange: editText,
    },
    {
      disturbance: "a copy of the marker",
      arrange: copyMarker,
    },
  ];

  test.each(disturbances)(
    "keeps a lost opening with $disturbance uncertain",
    /** The unchanged lost answer is the control. */
    async function keepDisturbed({ arrange }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      world.forge.control("lose");

      arrange(world, authority.grant);

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
        operationId: null,
      });

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  test(
    "does not take the review of a person as the result of a dropped write",
    /** The review of the person has the same text without a marker. */
    async function ignorePersonReview() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      /** Open the same review without a marker. */
      function openByPerson() {
        world.forge.open({
          title,
          body,
          draft: true,
        });
      }

      world.forge.control("drop");

      world.forge.onWrite(openByPerson);

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
        operationId: null,
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  /** Describe one way in which a host opens something else. */
  type Distortion = {
    /** Select the wire format. */
    readonly form: HostForm;

    /** Name the difference in the title. */
    readonly distortion: string;

    /** Replace fields of the opened review. */
    readonly changes: Parameters<World["forge"]["distort"]>[0];
  };

  /** Combine a provider with every distortion. */
  function distortionsOf({ form }: (typeof forms)[number]): readonly Distortion[] {
    return [
      {
        form,
        distortion: "a ready review",
        changes: {
          draft: false,
        },
      },
      {
        form,
        distortion: "another title",
        changes: {
          title: "Another title",
        },
      },
      {
        form,
        distortion: "another target",
        changes: {
          targetRef: "release",
        },
      },
    ];
  }

  test.each(forms.flatMap(distortionsOf))(
    "never publishes $distortion on $form",
    /** The host opens something else than approved. */
    async function refuseDistorted({ form, changes }) {
      const world = await openWorld(form);

      world.forge.setBranch(reviewTarget, "release", base);

      const request = openRequest(world);

      const authority = await approve(request);

      world.forge.distort(changes);

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
        operationId: null,
      });

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  test.each([
    {
      side: "source",
      site: reviewFork,
      ref: "feature",
      tips: {
        source: moved,
        target: base,
      },
      shownHead: moved,
    },
    {
      side: "target",
      site: reviewTarget,
      ref: "main",
      tips: {
        source: head,
        target: moved,
      },
      shownHead: head,
    },
  ])(
    "reports a $side that moved after the checks as stale",
    /** The branch moves while the write is on its way. */
    async function reportStale({ side, site, ref, tips, shownHead }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      /** Push to the branch. */
      function push() {
        world.forge.setBranch(site, ref, moved);
      }

      world.forge.onWrite(push);

      expectFields(await publish(world, request, authority), {
        result: "published",
        approved: {
          source: head,
          target: base,
        },
        observed: {
          review: {
            head: shownHead,
          },
          tips,
          stale: [side],
        },
      });
    },
  );

  test(
    "lists other open reviews and reports a later closed review",
    /** Another client opens the same pair while the write is on its way. */
    async function reportOthers() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      /** Open a review of the same pair. */
      function openRival() {
        world.forge.open();
      }

      world.forge.onWrite(openRival);

      expectFields(await publish(world, request, authority), {
        result: "published",
        observed: {
          review: {
            number: 22,
          },
          others: [21],
        },
      });

      world.forge.change(22, {
        state: "closed",
      });

      expectFields(await publish(world, request, authority), {
        result: "published",
        observed: {
          review: {
            number: 22,
            state: "closed",
          },
        },
      });
    },
  );

  test(
    "denies a role that may only read and records the denial",
    /** The role changes after the approval. */
    async function denyReader() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const audited = (await rowsOf("tessera_audit")).length;

      world.facts.role = "reviewer";

      expectEqual(await publish(world, request, authority), {
        denied: "approval",
      });

      expectEqual(world.forge.writes(), []);

      expectMore((await rowsOf("tessera_audit")).length, audited);
    },
  );

  test.each([
    {
      side: "source",
      alias: reviewFork.alias,
    },
    {
      side: "target",
      alias: reviewTarget.alias,
    },
  ])(
    "denies a write after the read grant of the $side ends",
    /** The grant ends after the approval. */
    async function denyUnreadable({ alias }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      world.facts.readable.delete(alias);

      expectEqual(await publish(world, request, authority), {
        denied: "forbidden",
      });

      expectEqual(world.forge.writes(), []);
    },
  );

  test(
    "sends nothing when the approval is revoked and accepts a new one",
    /** A new command with a new approval publishes. */
    async function refuseRevoked() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      expectFields(
        await publish(world, request, authority, {
          store: revokingStore(authority),
        }),
        {
          result: "refused",
          reason: "forbidden",
        },
      );

      expectEqual(world.forge.writes(), []);

      const again = openRequest(
        world,
        {},
        {
          requestId: "REQUEST-again",
        },
      );

      const renewed = await approve(again);

      expectFields(await publish(world, again, renewed), {
        result: "published",
        operationId: renewed.grant,
      });
    },
  );

  test(
    "writes once for concurrent calls and denies another content",
    /** The same request ID with another title is a conflict. */
    async function writeOnce() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      await Promise.all([publish(world, request, authority), publish(world, request, authority)]);

      expectFields(await publish(world, request, authority), {
        result: "published",
      });

      const other = openRequest(world, {
        title: "Another title",
      });

      expectEqual(await publish(world, other, authority), {
        denied: "conflict",
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  test(
    "stores one receipt for each returning call",
    /** A denied call and a refused plan add none. */
    async function storeReceipts() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const first = await publish(world, request, authority);

      const repeated = await publish(world, request, authority);

      expectFields(
        await publish(
          world,
          openRequest(world, {
            title: "Draft: Add the journal",
          }),
          authority,
        ),
        {
          result: "refused",
          reason: "draft-prefix",
        },
      );

      world.facts.readable.delete(reviewFork.alias);

      expectEqual(await publish(world, request, authority), {
        denied: "forbidden",
      });

      expectEqual(await storedReceipts(), [first, repeated]);
    },
  );

  /** Carry out and answer the write. */
  function keepAnswer() {}

  /** Lose the answer to the write. */
  function dropWrite({ forge }: World) {
    forge.control("drop");
  }

  /** Move the source before the write. */
  function moveBeforeWrite(world: World) {
    moveSource(world);
  }

  test.each([
    {
      outcome: "a published opening",
      arrange: keepAnswer,
      result: "published",
    },
    {
      outcome: "a lost answer",
      arrange: dropWrite,
      result: "uncertain",
    },
    {
      outcome: "a refusal",
      arrange: moveBeforeWrite,
      result: "refused",
    },
  ])(
    "stores no token and no text after $outcome",
    /** Read every stored row as text. */
    async function keepTextSecret({ arrange, result }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      arrange(world);

      const receipt = await publish(world, request, authority);

      expectFields(receipt, {
        result,
      });

      const secrets = [syntheticToken(firstSite.instance), title, "First line", "Second line"];

      expectWithout(JSON.stringify(receipt), secrets);

      expectWithout(await storedText(), secrets);
    },
  );

  /** Describe one preview and what it shows. */
  const previewCases: readonly {
    /** Name the situation in the title. */
    readonly situation: string;

    /** Select the previewed write. */
    readonly kind: WriteKind;

    /** Introduce the situation. */
    readonly arrange: (world: World) => void;

    /** List the expected fields of the preview. */
    readonly expected: object;
  }[] = [
    {
      situation: "an opening without a cause",
      kind: "open",
      arrange: keepAnswer,
      expected: {
        refusal: null,
        tips: {
          source: head,
          target: base,
        },
        review: null,
        notices: [
          "moving-head",
          "duplicate-race",
          "repository-by-name",
          "readers-can-change",
          "source-by-owner",
        ],
      },
    },
    {
      situation: "a change without a cause",
      kind: "update",
      arrange: keepAnswer,
      expected: {
        refusal: null,
        tips: {
          source: head,
          target: base,
        },
        review: {
          number: 21,
        },
        notices: ["unconditional-edit", "repository-by-name", "readers-can-change"],
      },
    },
    {
      situation: "a moved source",
      kind: "open",
      arrange: moveBeforeWrite,
      expected: {
        refusal: "head-moved",
      },
    },
    {
      situation: "a moved target",
      kind: "open",
      arrange: moveTarget,
      expected: {
        refusal: "target-moved",
      },
    },
    {
      situation: "an open review of the pair",
      kind: "open",
      arrange: openOneDuplicate,
      expected: {
        refusal: "exists",
        review: {
          number: 21,
        },
      },
    },
    {
      situation: "a title that a person edited",
      kind: "update",
      arrange: editTitle,
      expected: {
        refusal: "changed",
      },
    },
  ];

  test.each(previewCases)(
    "previews $situation without a record and a write",
    /** Read the host and change nothing. */
    async function previewSituation({ kind, arrange, expected }) {
      const world = await openWorld();

      const request = await commandFor(world, kind);

      const authority = await approve(request);

      arrange(world);

      expectFields(await preview(world, request, authority), {
        success: expected,
      });

      expectEqual(world.forge.writes(), []);

      expectEqual(await rowsOf("tessera_host_operations"), []);

      expectEqual(await rowsOf("tessera_review_requests"), []);
    },
  );

  test(
    "previews a disabled route without a request to the host",
    /** The enabled route is the control. */
    async function previewDisabled() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const before = world.servers.first.requests().length;

      expectFields(
        await preview(world, request, authority, {
          routes: [],
        }),
        {
          success: {
            refusal: "disabled",
            visibility: null,
            tips: null,
            notices: [
              "moving-head",
              "duplicate-race",
              "repository-by-name",
              "readers-can-change",
              "source-by-owner",
            ],
          },
        },
      );

      expectEqual(world.servers.first.requests().length, before);

      expectFields(await preview(world, request, authority), {
        success: {
          refusal: null,
        },
      });
    },
  );

  test.each([
    {
      side: "source",
      alias: reviewFork.alias,
    },
    {
      side: "target",
      alias: reviewTarget.alias,
    },
  ])(
    "fails a preview without the read grant of the $side",
    /** No request reaches the host. */
    async function failUnreadable({ alias }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const before = world.servers.first.requests().length;

      world.facts.readable.delete(alias);

      expectFields(await preview(world, request, authority), {
        failure: {
          _tag: "AccessDenied",
        },
      });

      expectEqual(world.servers.first.requests().length, before);
    },
  );

  test.each([
    {
      side: "source",
      alias: reviewFork.alias,
    },
    {
      side: "target",
      alias: reviewTarget.alias,
    },
  ])(
    "fails a preview whose read grant of the $side ends while it runs",
    /** The grant ends after the first read of a branch. */
    async function failEndedPreview({ alias }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      /** End the grant once a branch was read. */
      function endGrant() {
        return Effect.sync(
          /** Remove the alias. */
          function remove() {
            world.facts.readable.delete(alias);
          },
        );
      }

      /** Read a branch and end the grant behind it. */
      function tip(...asked: Parameters<World["provider"]["tip"]>) {
        return Effect.tap(world.provider.tip(...asked), endGrant);
      }

      const route = routeTo(world, {
        provider: {
          ...world.provider,
          tip,
        },
      });

      expectFields(
        await preview(world, request, authority, {
          routes: [route],
        }),
        {
          failure: {
            _tag: "AccessDenied",
          },
        },
      );
    },
  );

  /** Keep the read grant of the source. */
  function keepGrant() {}

  /** End the read grant of the source. */
  function endSourceGrant({ facts }: World) {
    facts.readable.delete(reviewFork.alias);
  }

  test.each([
    {
      grant: "ends",
      during: endSourceGrant,
      failure: "AccessDenied",
    },
    {
      grant: "stays",
      during: keepGrant,
      failure: "RepositoryDenied",
    },
  ])(
    "fails a preview of another target repository with $failure when the source grant $grant",
    /** The host answers the lookup of the target repository with another ID. */
    async function failOtherTarget({ during, failure }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      /** Run the step of the case, then answer with another repository at the configured path. */
      function answerOtherRepository() {
        during(world);

        return success({
          id: 999,
          full_name: reviewTarget.path.join("/"),
        });
      }

      world.servers.first.answerWith(
        hostRoutes.github.repository(reviewTarget.path),
        answerOtherRepository,
      );

      expectFields(await preview(world, request, authority), {
        failure: {
          _tag: failure,
        },
      });
    },
  );

  test.each(forms)(
    "describes the review from another source that the write answer shows on $form",
    /** Only the call with the answer knows the review, since the lookup of the pair misses it. */
    async function describeOtherSource({ form }) {
      const world = await openWorld(form);

      const request = openRequest(world);

      const authority = await approve(request);

      world.forge.distort({
        sourceRepositoryId: reviewSibling.repositoryId,
      });

      const { url } = observedReview(world);

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
        operationId: null,
        observed: {
          review: {
            number: 21,
            url,
            version: expectDigest(),
          },
          others: [],
        },
      });

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
        observed: {
          review: null,
        },
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  /** Fail after the write has started and no answer proves its result. */
  function sendUnanswered(
    ...[, , progress]: Parameters<HostWrite<"unreachable">["send"]>
  ): Effect.Effect<void, "unreachable"> {
    progress.answer = "unknown";

    return Effect.fail("unreachable");
  }

  /** Fail before the write starts. */
  function sendNothing(): Effect.Effect<void, "unreachable"> {
    return Effect.fail("unreachable");
  }

  /** Reserve in the real store once, and deny the approval at every later reservation. */
  function endingStore(): ReviewServices["store"] {
    let reserved = false;

    /** Forward the first reservation alone. */
    function reserveOperation(
      ...asked: Parameters<ReviewServices["store"]["reserveOperation"]>
    ): ReturnType<ReviewServices["store"]["reserveOperation"]> {
      if (reserved) {
        return Effect.fail(
          new HostDenied({
            reason: "approval",
          }),
        );
      }

      reserved = true;

      return hostOperationStore.reserveOperation(...asked);
    }

    return {
      ...hostOperationStore,
      reserveOperation,
    };
  }

  /** Supply the real store unchanged. */
  function realStore(): ReviewServices["store"] {
    return hostOperationStore;
  }

  /** List no effect of any operation. */
  function observeNothing() {
    return Effect.succeed([]);
  }

  /** Name no reason against the route. */
  function withholdNothing() {
    return undefined;
  }

  /** Describe how a delivery ends for one behavior of the sender. */
  const sentEnds: readonly {
    /** Name the sent write in the title. */
    readonly sent: string;

    /** Supply the store of the delivery. */
    readonly store: () => ReviewServices["store"];

    /** Behave as the sender of the write. */
    readonly send: HostWrite<"unreachable">["send"];

    /** List the expected fields of the result. */
    readonly expected: object;
  }[] = [
    {
      sent: "a write without an answer",
      store: endingStore,
      send: sendUnanswered,
      expected: {
        failure: {
          _tag: "HostDenied",
          reason: "approval",
        },
      },
    },
    {
      sent: "a write that never started",
      store: realStore,
      send: sendNothing,
      expected: {
        success: {
          kind: "settled",
          outcome: {
            result: "absent",
          },
          reason: "unreachable",
        },
      },
    },
  ];

  test.each(sentEnds)(
    "ends a delivery of $sent truthfully",
    /** Deliver the approved opening with a controlled sender. */
    async function endDelivery({ store, send, expected }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const { intent, payload } = Result.getOrThrow(reviewPlan(request));

      const write: HostWrite<"unreachable"> = {
        intent,
        payload,
        services: servicesFor(world, authority, {
          store: store(),
        }),
        withheld: withholdNothing,
        observe: observeNothing,
        send,
      };

      const delivery = Effect.result(deliverWrite(write, authority));

      expectFields(await database().runPromise(delivery), expected);
    },
  );

  /** Publish and require a receipt without a description of the host, stored once. */
  async function expectUnobserved(world: World, request: ReviewRequest) {
    const authority = await approve(request);

    const returned = await publish(world, request, authority);

    expectFields(returned, {
      result: "published",
      operationId: authority.grant,
      observed: null,
    });

    expectEqual(await storedReceipts(), [returned]);

    expectEqual(world.forge.writes().length, 1);
  }

  /** Change the body of a review whose source branch has an ideographic space in its name. */
  function changeOfSpacedBranch(world: World) {
    const sourceRef = "fea\u3000ture";

    world.forge.setBranch(reviewFork, sourceRef, head);

    world.forge.open({
      title,
      body,
      sourceRef,
    });

    return updateRequest(world, {
      field: "body",
      value: "Other line",
    });
  }

  /** Open a review whose page address the host shows with a space. */
  async function openingWithSpacedPage(world: World) {
    world.forge.distort({
      url: `${world.servers.first.origin}/a page`,
    });

    return openRequest(world);
  }

  /** Open a review whose page address is longer than a receipt accepts. */
  async function openingWithLongPage(world: World) {
    world.forge.distort({
      url: `${world.servers.first.origin}/${"a".repeat(2000)}`,
    });

    return openRequest(world);
  }

  /**
   * Build an opening whose answer will show a page address with a character that reverses the text
   * direction.
   */
  async function openingWithReversedPage(world: World) {
    world.forge.distort({
      url: `${world.servers.first.origin}/a\u202Epage`,
    });

    return openRequest(world);
  }

  // The test "opens a review on $form with draft $draft" is the published control with a page.
  test.each([
    {
      text: "a hidden character in its page",
      arrange: openingWithReversedPage,
    },
    {
      text: "a source branch with an ideographic space",
      arrange: changeOfSpacedBranch,
    },
    {
      text: "a page address with a space",
      arrange: openingWithSpacedPage,
    },
    {
      text: "a page address beyond 2000 characters",
      arrange: openingWithLongPage,
    },
  ])(
    "keeps the receipt of a published write with $text",
    /** Text of the host that a receipt cannot hold leaves only the description out. */
    async function keepReceipt({ arrange }) {
      const world = await openWorld();

      await expectUnobserved(world, await arrange(world));
    },
  );

  /** Open a review whose body has a line that GitLab runs as a command. */
  async function openingWithQuickAction(world: World) {
    return openRequest(world, {
      body: "First line\n/target_branch release",
    });
  }

  /** Change the title of a seeded review. */
  function titleChange(world: World) {
    seedReview(world);

    return updateRequest(world, {
      field: "title",
      value: "Keep the journal",
    });
  }

  /** Name the writes whose text GitLab would not keep as approved. */
  const gitlabTexts: readonly {
    /** Name the write in the title. */
    readonly command: string;

    /** Name the refusal on GitLab. */
    readonly reason: ReviewReason;

    /** Build the request of the write. */
    readonly arrange: (world: World) => Promise<ReviewRequest>;
  }[] = [
    {
      command: "an opening with a quick action in its body",
      reason: "text",
      arrange: openingWithQuickAction,
    },
    {
      command: "a change of the title",
      reason: "draft-change",
      arrange: titleChange,
    },
  ];

  test.each(gitlabTexts)(
    "refuses $command on gitlab without a request to the host",
    /** Preview and publish name the same reason and keep nothing. */
    async function refuseGitlabText({ reason, arrange }) {
      const world = await openWorld("gitlab");

      const request = await arrange(world);

      const authority = await approve(request);

      const before = world.servers.first.requests().length;

      expectFields(await preview(world, request, authority), {
        success: {
          refusal: reason,
          tips: null,
        },
      });

      expectFields(await publish(world, request, authority), {
        result: "refused",
        reason,
        operationId: null,
        observed: null,
      });

      expectEqual(await rowsOf("tessera_host_operations"), []);

      expectEqual(await rowsOf("tessera_review_requests"), []);

      expectEqual(world.servers.first.requests().length, before);

      expectEqual(world.forge.writes(), []);
    },
  );

  test.each(gitlabTexts)(
    "publishes $command on github",
    /** The other provider keeps the same text as approved. */
    async function publishGithubText({ arrange }) {
      const world = await openWorld();

      const request = await arrange(world);

      const authority = await approve(request);

      expectFields(await publish(world, request, authority), {
        result: "published",
        operationId: authority.grant,
      });
    },
  );

  /** Ask to open the review as the host allows it. */
  async function openingAsApproved(world: World) {
    return openRequest(world);
  }

  /** Change the body of a seeded review. */
  function bodyChange(world: World) {
    return commandFor(world, "update");
  }

  /** Change the draft state of a seeded review. */
  function draftStateChange(world: World) {
    seedReview(world);

    return updateRequest(world, {
      field: "draft",
      value: true,
    });
  }

  /** Ask to open a review whose source moves before the preview. */
  async function openingWithMovedSource(world: World) {
    const request = openRequest(world);

    moveSource(world);

    return request;
  }

  const openingText = {
    kind: "open",
    opening: {
      title,
      body,
    },
  };

  /** Name the previews with the text that the write would give to the host. */
  const previewTexts: readonly {
    /** Name the write in the title. */
    readonly write: string;

    /** Select the wire format. */
    readonly form: HostForm;

    /** Build the request of the write. */
    readonly arrange: (world: World) => Promise<ReviewRequest>;

    /** Replace services for the preview. */
    readonly changes: Partial<ReviewServices>;

    /** Name the refusal, or null for an accepted write. */
    readonly refusal: ReviewReason | null;

    /** Supply the expected text. A change of the draft state has none. */
    readonly text: object | null;

    /** List the further fields of a preview that did not read the host. */
    readonly unread?: object;
  }[] = [
    {
      write: "an opening",
      form: "github",
      arrange: openingAsApproved,
      changes: {},
      refusal: null,
      text: openingText,
    },
    {
      write: "a change of the body",
      form: "github",
      arrange: bodyChange,
      changes: {},
      refusal: null,
      text: {
        kind: "update",
        change: {
          field: "body",
          value: "Other line",
        },
      },
    },
    {
      write: "a change of the title",
      form: "github",
      arrange: titleChange,
      changes: {},
      refusal: null,
      text: {
        kind: "update",
        change: {
          field: "title",
          value: "Keep the journal",
        },
      },
    },
    {
      write: "an opening refused for a moved source",
      form: "github",
      arrange: openingWithMovedSource,
      changes: {},
      refusal: "head-moved",
      text: openingText,
    },
    {
      write: "an opening refused before the host is read",
      form: "gitlab",
      arrange: openingWithQuickAction,
      changes: {},
      refusal: "text",
      text: {
        kind: "open",
        opening: {
          title,
          body: "First line\n/target_branch release",
        },
      },
    },
    {
      write: "an opening on a disabled route",
      form: "github",
      arrange: openingAsApproved,
      changes: {
        routes: [],
      },
      refusal: "disabled",
      text: openingText,
      unread: {
        visibility: null,
      },
    },
    {
      write: "a change of the draft state",
      form: "github",
      arrange: draftStateChange,
      changes: {},
      refusal: "draft-change",
      text: null,
    },
  ];

  test.each(previewTexts)(
    "previews the exact text of $write",
    /** The preview shows what the approval would send, without the marker. */
    async function previewText({ form, arrange, changes, refusal, text, unread }) {
      const world = await openWorld(form);

      const request = await arrange(world);

      // A refused request has no plan of its own, and a preview consumes no approval.
      const authority = await approve(openRequest(world));

      const shown = Result.getOrThrow(await preview(world, request, authority, changes));

      expectEqual(
        shown,
        expect.objectContaining({
          refusal,
          text,
          ...unread,
        }),
      );
    },
  );

  test(
    "names a disabled route before a quick action on gitlab",
    /** The route is judged before the text of the provider. */
    async function disabledBeforeText() {
      const world = await openWorld("gitlab");

      const request = await openingWithQuickAction(world);

      const authority = await approve(request);

      expectFields(
        await publish(world, request, authority, {
          routes: [],
        }),
        {
          result: "refused",
          reason: "disabled",
        },
      );
    },
  );

  /** Keep the arguments of every receipt, then store it in the real journal. */
  function keepingJournal() {
    const keys: Parameters<typeof recordReview>[0][] = [];

    /** Keep the key, then store the receipt. */
    function record(...[key, receipt]: Parameters<typeof recordReview>) {
      keys.push(key);

      return recordReview(key, receipt);
    }

    return {
      keys,
      record,
    };
  }

  test(
    "writes and records its own copy of the request",
    /** The caller changes its object while the host answers the first read, before the write. */
    async function ownRequest() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      /** Change the object of the caller, then confirm the target repository. */
      function changeRequest() {
        Object.assign(request, {
          requestId: "REQUEST-changed",
        });

        Object.assign(request.opening, {
          title: "Changed title",
          body: "Changed body",
        });

        Object.assign(request.opening.source, {
          revision: moved,
        });

        return success({
          id: 101,
          full_name: "acme/widgets",
          visibility: "private",
        });
      }

      world.servers.first.answerWith(
        hostRoutes.github.repository(reviewTarget.path),
        changeRequest,
      );

      const journal = keepingJournal();

      expectFields(
        await publish(world, request, authority, {
          record: journal.record,
        }),
        {
          result: "published",
          operationId: authority.grant,
          approved: {
            source: head,
            target: base,
          },
        },
      );

      expectFields(reviewOf(world, 21), {
        title,
        head,
      });

      expectEqual(splitMarker(reviewOf(world, 21).body), {
        body,
        marker: markerOf(authority.grant),
      });

      expectEqual(journal.keys, [
        {
          projectId,
          actorId: "ACTOR-owner",
          requestId: "REQUEST-open",
          runId: "RUN-a",
        },
      ]);
    },
  );

  /** Publish, abort the call after one answer of the host and require that it rejects. */
  async function interruptAfter(
    world: World,
    request: ReviewRequest,
    authority: OwnerAuthority,
    address: string,
  ) {
    const controller = new AbortController();

    const host = abortingAfter(world.host, address, controller);

    const services = servicesFor(world, authority, {
      host,
    });

    const call = database().runPromise(publishReviewRequest(request, authority, services), {
      signal: controller.signal,
    });

    await expectRejected(call);
  }

  /** Repeat the command, which publishes under the same approval. */
  async function finishSameCommand(world: World, request: OpenRequest, authority: OwnerAuthority) {
    expectFields(await publish(world, request, authority), {
      result: "published",
      operationId: authority.grant,
    });
  }

  /** Repeat the command, which stays open, then publish a new command with a new approval. */
  async function finishNewCommand(world: World, request: OpenRequest, authority: OwnerAuthority) {
    expectFields(await publish(world, request, authority), {
      result: "uncertain",
    });

    expectEqual(world.forge.writes(), []);

    const again = openRequest(
      world,
      {},
      {
        requestId: "REQUEST-again",
      },
    );

    const renewed = await approve(again);

    expectFields(await publish(world, again, renewed), {
      result: "published",
      operationId: renewed.grant,
    });
  }

  /** Name the reads of a write before and after its operation is marked as sent. */
  const interruptions: readonly {
    /** Name the interrupted read in the title. */
    readonly read: string;

    /** Supply the end of the path of the request. */
    readonly address: string;

    /** Publish after the interruption. */
    readonly finish: (
      world: World,
      request: OpenRequest,
      authority: OwnerAuthority,
    ) => Promise<void>;
  }[] = [
    {
      read: "the target repository",
      address: "/repos/acme/widgets",
      finish: finishSameCommand,
    },
    {
      read: "the source branch",
      address: "/branches/feature",
      finish: finishNewCommand,
    },
  ];

  test.each(interruptions)(
    "writes once after an interruption at the read of $read",
    /** The abort follows a real answer, so no step is cut off while it runs. */
    async function resumeInterrupted({ address, finish }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      await interruptAfter(world, request, authority, address);

      expectEqual(world.forge.writes(), []);

      await finish(world, request, authority);

      expectEqual(world.forge.writes().length, 1);
    },
  );

  /** Run a step each time the host is asked for the target after the write arrived. */
  function duringLaterLook({ servers, forge }: World, step: () => void) {
    let looks = 0;

    /** Run the step once the write arrived, then report the target as configured. */
    function report() {
      if (forge.writes().length > 0) {
        looks += 1;

        step();
      }

      return success({
        id: Number(reviewTarget.repositoryId),
        full_name: reviewTarget.path.join("/"),
        visibility: "private",
      });
    }

    servers.first.answerWith(hostRoutes.github.repository(reviewTarget.path), report);

    /** Count the lookups after the write. */
    function count() {
      return looks;
    }

    return count;
  }

  /** Read the refused writes and outcomes of one request. */
  async function hostRefusals({ requestId }: ReviewRequest) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select actor_id,event,result,reason from tessera_audit
        where request_id=${requestId} and event in ('write','result') order by id`,
    );
  }

  test.each([
    {
      side: "source",
      alias: reviewFork.alias,
    },
    {
      side: "target",
      alias: reviewTarget.alias,
    },
  ])(
    "denies the outcome when the $side grant ends in the look after the write",
    /** Return the grant and receive the stored outcome without another write. */
    async function denyEndedLook({ alias }) {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      /** End the read grant of one side. */
      function revoke() {
        world.facts.readable.delete(alias);
      }

      const countLooks = duringLaterLook(world, revoke);

      const denied = await publish(world, request, authority);

      const refusalEntries = await hostRefusals(request);

      const operations = await rowsOf("tessera_host_operations");

      const receipts = await rowsOf("tessera_review_requests");

      expectEqual(denied, {
        denied: "forbidden",
      });

      expectEqual(countLooks() > 0, true);

      expectEqual(refusalEntries, [
        {
          actor_id: "ACTOR-owner",
          event: "result",
          result: "denied",
          reason: "forbidden",
        },
      ]);

      expectFields(operations, [
        {
          state: "observed",
        },
      ]);

      expectEqual(receipts, []);

      // The later lookups keep the returned grant.
      duringLaterLook(world, keepGrant);

      world.facts.readable.add(alias);

      const returned = await publish(world, request, authority);

      expectFields(returned, {
        result: "published",
        operationId: authority.grant,
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  test(
    "returns the receipt when the grants hold in the look after the write",
    /** Notice the same lookup as the ended grants and change nothing. */
    async function keepGrantsInLook() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const countLooks = duringLaterLook(world, keepGrant);

      const returned = await publish(world, request, authority);

      const refusalEntries = await hostRefusals(request);

      const receipts = await storedReceipts();

      expectFields(returned, {
        result: "published",
        operationId: authority.grant,
      });

      expectEqual(countLooks() > 0, true);

      expectEqual(refusalEntries, []);

      expectEqual(receipts, [returned]);
    },
  );

  /** Describe what happens at a read of access facts during a publication. */
  type FactsStep = (
    /** Supply the recorded decisions that the step can withdraw. */
    routes: ReviewRoute[],
    /** Supply the facts that the step can change. */
    world: World,
  ) => Effect.Effect<void>;

  /** Identify the last read of a branch or a review that a command makes before its write. */
  type LastRead = {
    /** Detect the read. */
    readonly matches: (request: ReceivedRequest) => boolean;

    /** Count the matching reads since the host named its account. */
    readonly times: number;
  };

  /** Detect a read of review 21. */
  function readsReview({ path }: ReceivedRequest) {
    return /\/(?:pulls|merge_requests)\/21$/u.test(path);
  }

  /** A change is selected by its review, so the check of the identity already reads it once. */
  const lastReads: Readonly<Record<WriteKind, LastRead>> = {
    open: {
      matches: readsSourceBranch,
      times: 1,
    },
    update: {
      matches: readsReview,
      times: 2,
    },
  };

  /** Detect the read of the account, which begins each check of an identity. */
  function namesAccount({ path }: ReceivedRequest) {
    return path.endsWith("/user");
  }

  /** Detect a read of the target repository itself, which also reports its readers. */
  const readsTarget = readsRepositoryAt(reviewTarget.path);

  /** Give the requests since the last read of the account, or all of them without such a read. */
  function sinceAccount(requests: readonly ReceivedRequest[]) {
    const identified = requests.findLastIndex(namesAccount);

    return requests.slice(identified + 1);
  }

  /** Count the requests that match. */
  function countMatches(requests: readonly ReceivedRequest[], matches: LastRead["matches"]) {
    return requests.filter(matches).length;
  }

  /** Give the requests behind the last matching read, or all of them without such a read. */
  function behindLastMatch(requests: readonly ReceivedRequest[], matches: LastRead["matches"]) {
    const last = requests.findLastIndex(matches);

    return requests.slice(last + 1);
  }

  /** Give the requests behind the last read of a branch or review, or nothing before that read. */
  function behindLastRead(requests: readonly ReceivedRequest[], lastRead: LastRead) {
    const sinceIdentified = sinceAccount(requests);

    if (countMatches(sinceIdentified, lastRead.matches) !== lastRead.times) {
      return null;
    }

    return behindLastMatch(sinceIdentified, lastRead.matches);
  }

  /** Say whether the requests that a step waits for have arrived behind the last read. */
  type Arrived = (behind: readonly ReceivedRequest[]) => boolean;

  /** Wait for nothing more, so that the step runs before the readers are read. */
  function noMoreRequests() {
    return true;
  }

  /** Wait for the read of the readers, so that the step runs directly before the write. */
  function readersRead(behind: readonly ReceivedRequest[]) {
    return behind.some(readsTarget);
  }

  /** Say what had arrived at the host when a step ran. */
  type ReachedState = {
    /** Count the reads of the target repository behind the last read. */
    readonly readersReads: number;

    /** Count the writes. */
    readonly writes: number;
  };

  /** Choose the facts read at which a step runs. */
  type FactsMoment = {
    /** Identify the last read of a branch or review before the write. */
    readonly lastRead: LastRead;

    /** Detect the requests that have to arrive behind that read. */
    readonly arrived: Arrived;

    /** Count the matching facts reads that go by before the step. */
    readonly skippedReads: number;
  };

  /** Count the reads of the target repository among these requests. */
  function countTargetReads(requests: readonly ReceivedRequest[]) {
    return countMatches(requests, readsTarget);
  }

  /** Run a step once, at the facts read of the target that this moment names. */
  function stepAtFacts(
    world: World,
    authority: OwnerAuthority,
    during: Effect.Effect<void>,
    { lastRead, arrived, skippedReads }: FactsMoment,
  ) {
    const { caller: readerOf } = ownerServices(world.facts, authority);

    /** Count the matching facts reads that still go by. */
    let remaining = skippedReads;

    /**
     * Give the state at the awaited facts read, or null at any other one. Each earlier matching
     * read uses up one skip.
     */
    function matchFactsRead({ alias }: RepositoryBinding): ReachedState | null {
      const behind = behindLastRead(world.servers.first.requests(), lastRead);

      const isAwaited = behind !== null && arrived(behind);

      const isTarget = alias === reviewTarget.alias;

      const isMatching = isAwaited && isTarget;

      if (!isMatching) {
        return null;
      }

      if (remaining > 0) {
        remaining -= 1;

        return null;
      }

      return {
        readersReads: countTargetReads(behind),
        writes: world.forge.writes().length,
      };
    }

    /** Supply the step of the awaited read. */
    function runStep() {
      return during;
    }

    const { caller, stateAtStep } = callerOnceAt(readerOf, matchFactsRead, runStep);

    /** Say whether a facts read was held up. */
    function wasReached() {
      return stateAtStep() !== null;
    }

    return {
      caller,
      wasReached,
      arrivedBefore: stateAtStep,
    };
  }

  /** Run a step between the last read of a branch or review and the read of the readers. */
  function stepBeforeReaders(
    world: World,
    authority: OwnerAuthority,
    during: Effect.Effect<void>,
    lastRead: LastRead,
  ) {
    return stepAtFacts(world, authority, during, {
      lastRead,
      arrived: noMoreRequests,
      skippedReads: 0,
    });
  }

  /**
   * Run a step at the facts read of the write, which follows the read of the readers. It serves an
   * opening only.
   */
  function stepBeforeWriteFacts(
    world: World,
    authority: OwnerAuthority,
    during: Effect.Effect<void>,
  ) {
    // The first facts read after the readers checks their answer. The second belongs to the write.
    // A step at the first would also pass with an approval asked before the write is prepared.
    return stepAtFacts(world, authority, during, {
      lastRead: lastReads.open,
      arrived: readersRead,
      skippedReads: 1,
    });
  }

  /** Lower the owner's role, so that the approval no longer covers the write. */
  function endApproval(_routes: ReviewRoute[], { facts }: World) {
    return Effect.sync(
      /** Keep only the right to read. */
      function lowerRole() {
        facts.role = "reviewer";
      },
    );
  }

  /** Let the whole preparation limit pass on the test clock. */
  function passThirtySeconds() {
    return TestClock.adjust("30 seconds");
  }

  /** Change nothing at the step. */
  function changeNothing() {
    return Effect.void;
  }

  /** Publish an approved request on a test clock, which starts for each call anew. */
  function publishOnTestClock(
    request: ReviewRequest,
    authority: OwnerAuthority,
    services: ReviewServices,
  ) {
    const call = publishReviewRequest(request, authority, services);

    const answer = Effect.map(Effect.result(call), answerOf);

    return database().runPromise(Effect.provide(answer, TestClock.layer()));
  }

  /** Publish an approved opening on a test clock, with slow access facts before its write. */
  async function publishWithSlowFacts(during: FactsStep) {
    const world = await openWorld();

    const request = openRequest(world);

    const authority = await approve(request);

    const routes = [routeTo(world)];

    const slow = stepBeforeWriteFacts(world, authority, during(routes, world));

    /** Count the facts reads behind the step that no write had followed yet. */
    let factsAfterStep = 0;

    /** Count a read of any repository that follows the step while no write has arrived. */
    function countLaterFacts() {
      const followsStep = slow.arrivedBefore() !== null;

      const precedesWrite = world.forge.writes().length === 0;

      const isBetween = followsStep && precedesWrite;

      if (isBetween) {
        factsAfterStep += 1;
      }

      return Effect.void;
    }

    const services = servicesFor(world, authority, {
      // The outer count runs before the step, so the awaited read itself is not counted.
      caller: callerSteppingBeforeFacts(slow.caller, countLaterFacts),
      routes,
    });

    const returned = await publishOnTestClock(request, authority, services);

    return {
      world,
      authority,
      returned,
      arrivedBefore: slow.arrivedBefore,
      factsAfterStep,
    };
  }

  /** Require that the step ran behind the read of the readers and before any write. */
  function expectStepBeforeWrite(arrived: ReachedState | null) {
    const readersWereRead = (arrived?.readersReads ?? 0) > 0;

    expectEqual(readersWereRead, true);

    expectEqual(arrived?.writes, 0);
  }

  test.each([
    {
      cause: "the approval ends",
      during: endApproval,
      expected: {
        reason: "forbidden",
      },
    },
    {
      cause: "the decision is withdrawn",
      during: withdrawDecision,
      expected: {
        reason: "disabled",
        stored: true,
      },
    },
    {
      cause: "30 seconds pass",
      during: passThirtySeconds,
      expected: {
        reason: "unconfirmed",
      },
    },
  ])(
    "sends nothing when $cause while the access facts are slow",
    /** The last check of the approval has to follow the facts, directly before the request. */
    async function sendNothingAfterSlowFacts({ during, expected }) {
      const { world, returned, arrivedBefore } = await publishWithSlowFacts(during);

      const rows = await rowsOf("tessera_host_operations");

      expectStepBeforeWrite(arrivedBefore());

      expectUnsentRefusal(world.forge.writes(), returned, rows, expected.reason);

      expectFields(returned, expected);
    },
  );

  test(
    "publishes once when slow access facts change nothing before the write",
    /** The same delay without a cause keeps the approved write. */
    async function publishAfterSlowFacts() {
      const { world, authority, returned, arrivedBefore, factsAfterStep } =
        await publishWithSlowFacts(changeNothing);

      expectStepBeforeWrite(arrivedBefore());

      expectEqual(factsAfterStep, 0);

      expectPublishedOnce(world.forge.writes(), returned, authority);
    },
  );

  /**
   * Publish an approved opening and run a step each time the host lookup asks for access facts,
   * which it first does between the reservation and the mark.
   */
  async function publishAcrossReservation(during: FactsStep) {
    const world = await openWorld();

    const request = openRequest(world);

    const authority = await approve(request);

    const routes = [routeTo(world)];

    const { caller: readerOf } = ownerServices(world.facts, authority);

    /** Run the step before the facts of one repository resolve. */
    function step() {
      return during(routes, world);
    }

    const returned = await publish(world, request, authority, {
      caller: callerSteppingBeforeFacts(readerOf, step),
      routes,
    });

    return {
      world,
      request,
      authority,
      returned,
    };
  }

  test(
    "names a decision withdrawn after the reservation and says the operation is stored",
    /** The same command under the same approval publishes once the decision is back. */
    async function nameDecisionWithdrawnAfterReservation() {
      const { world, request, authority, returned } =
        await publishAcrossReservation(withdrawDecision);

      const operations = await rowsOf("tessera_host_operations");

      const kept = await storedReceipts();

      expectFields(returned, {
        result: "refused",
        reason: "disabled",
        operationId: null,
        stored: true,
      });

      expectEqual(world.forge.writes(), []);

      expectFields(operations, [
        {
          state: "recorded",
        },
      ]);

      expectEqual(kept, [returned]);

      const published = await publish(world, request, authority);

      const receipts = await storedReceipts();

      expectPublishedOnce(world.forge.writes(), published, authority);

      // Receipts are kept oldest first, so the last one of the command is the published one.
      expectEqual(receipts, [returned, published]);
    },
  );

  // nameDecisionWithdrawnAfterReservation, with the read access kept, is the control of this one.
  test(
    "returns no receipt when read access ends with the decision after the reservation",
    /** The stored operation is not named to a caller who may no longer read it. */
    async function denyWithdrawnAndUnreadable() {
      const { world, returned } = await publishAcrossReservation(withdrawTargetDecisionAndAccess);

      const receipts = await storedReceipts();

      expectEqual(returned, {
        denied: "forbidden",
      });

      expectEqual(receipts, []);

      expectEqual(world.forge.writes(), []);
    },
  );

  test(
    "returns no receipt when read access ends with the decision right after the reads are checked",
    /** The denial of the approval checks no access, so the check before the receipt has to. */
    async function denyUnreadableBeforeReceipt() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const routes = [routeTo(world)];

      // Both end after the mark has checked the reads and before it asks for the approval.
      const returned = await publish(world, request, authority, {
        routes,
        store: storeAfterReadChecks(withdrawTargetDecisionAndAccess(routes, world)),
      });

      const operations = await rowsOf("tessera_host_operations");

      const receipts = await storedReceipts();

      expectEqual(returned, {
        denied: "forbidden",
      });

      expectFields(operations, [
        {
          state: "recorded",
        },
      ]);

      expectEqual(receipts, []);

      expectEqual(world.forge.writes(), []);
    },
  );

  test(
    "reads no source branch for a write whose decision is withdrawn right after the mark",
    /** The route is judged again before the sender prepares its request. */
    async function stopWithdrawnAfterMark() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const routes = [routeTo(world)];

      const returned = await publish(world, request, authority, {
        routes,
        store: storeAfterMark(withdrawDecision(routes)),
      });

      const rows = await rowsOf("tessera_host_operations");

      const branchReads = sourceBranchReads(world);

      expectUnsentRefusal(world.forge.writes(), returned, rows, "disabled");

      expectFields(returned, {
        stored: true,
      });

      // A write without a route starts no sender, so nothing reads the source branch.
      expectEqual(branchReads, []);
    },
  );

  test(
    "names a decision that is missing from the start without a stored operation",
    /** Nothing is reserved for a write that no decision enables. */
    async function nameMissingDecision() {
      const world = await openWorld();

      const request = openRequest(world);

      const authority = await approve(request);

      const returned = await publish(world, request, authority, {
        routes: [],
      });

      const receipts = await storedReceipts();

      const operations = await rowsOf("tessera_host_operations");

      // The exact comparison also requires that the receipt claims no stored operation.
      expectEqual(returned, {
        kind: "open",
        result: "refused",
        reason: "disabled",
        operationId: null,
        ...repositoriesOf(world),
        approved: null,
        effect: null,
        observed: null,
      });

      expectEqual(world.forge.writes(), []);

      expectEqual(operations.length, 0);

      expectEqual(receipts, []);
    },
  );

  /** Publish an approved opening on a test clock with this last check. */
  async function publishWithLastCheck(check: LastCheck) {
    const world = await openWorld();

    const request = openRequest(world);

    const authority = await approve(request);

    const services = servicesFor(world, authority, {
      store: storeCheckedBy(check, authority),
    });

    const returned = await publishOnTestClock(request, authority, services);

    return {
      world,
      returned,
    };
  }

  test.each(failedChecks)(
    "names $expected.reason when $cause in the last check",
    /** Only a check that denied the authority says "forbidden". */
    async function nameFailedCheck({ check, expected }) {
      const { world, returned } = await publishWithLastCheck(check);

      const rows = await rowsOf("tessera_host_operations");

      expectUnsentRefusal(world.forge.writes(), returned, rows, expected.reason);

      // A denied or failed check is no ended decision.
      expect(returned).not.toHaveProperty("stored");
    },
  );

  test(
    "publishes once when the last check takes 29 seconds",
    /** The control of the slow check. */
    async function publishAfterSlowCheck() {
      const { world, returned } = await publishWithLastCheck(confirmThenWait("29 seconds"));

      expectFields(returned, {
        result: "published",
      });

      expectEqual(world.forge.writes().length, 1);
    },
  );

  /** Publish an approved opening and replace its decisions around the last check. */
  async function publishAcrossLastCheck(
    later: (world: World) => readonly ReviewRoute[],
    joinWithCheck: (change: () => void) => LastCheck = checkThenChange,
  ) {
    const world = await openWorld();

    const request = openRequest(world);

    const authority = await approve(request);

    const routes = [routeTo(world)];

    /** Record the later decisions from now on. */
    function recordLater() {
      replaceDecisions(routes, later(world));
    }

    const { store, countChecks } = countingStore(joinWithCheck, recordLater, authority);

    const returned = await publish(world, request, authority, {
      store,
      routes,
    });

    return {
      world,
      authority,
      returned,
      lastChecks: countChecks(),
    };
  }

  /** Record no decision. */
  function noDecision(): readonly ReviewRoute[] {
    return [];
  }

  /** Record a decision equal to the first one. */
  function equalDecision(world: World): readonly ReviewRoute[] {
    return [routeTo(world)];
  }

  test(
    "names a decision withdrawn after the last check passed as disabled and sends nothing",
    /** The decisions are read again before the write leaves. */
    async function refuseRouteWithdrawnAfterLastCheck() {
      const { world, returned, lastChecks } = await publishAcrossLastCheck(noDecision);

      const rows = await rowsOf("tessera_host_operations");

      expectEqual(lastChecks, 1);

      expectUnsentRefusal(world.forge.writes(), returned, rows, "disabled");

      expectFields(returned, {
        stored: true,
      });
    },
  );

  test(
    "names a denied last check and not a decision that is withdrawn right after it",
    /** The check already gave the reason, so the decisions are not read again. */
    async function nameDenialBeforeDecision() {
      const { world, returned, lastChecks } = await publishAcrossLastCheck(
        noDecision,
        denyThenChange,
      );

      const rows = await rowsOf("tessera_host_operations");

      expectEqual(lastChecks, 1);

      expectUnsentRefusal(world.forge.writes(), returned, rows, "forbidden");

      // A denied check is no ended decision.
      expect(returned).not.toHaveProperty("stored");
    },
  );

  // refuseRouteWithdrawnAfterLastCheck, at the same moment, is the control of this one.
  test(
    "publishes once when an equal decision is recorded after the last check passed",
    /** An equal decision changes nothing about the write. */
    async function publishUnderEqualRoute() {
      const { world, authority, returned, lastChecks } =
        await publishAcrossLastCheck(equalDecision);

      expectEqual(lastChecks, 1);

      expectPublishedOnce(world.forge.writes(), returned, authority);
    },
  );

  /** Publish an approved opening that is denied, and count the audit entries of that call. */
  async function publishAudited(world: World, changes: Partial<ReviewServices>) {
    const request = openRequest(world);

    const authority = await approve(request);

    const before = (await rowsOf("tessera_audit")).length;

    const returned = await publish(world, request, authority, changes);

    const added = (await rowsOf("tessera_audit")).length - before;

    return {
      request,
      authority,
      returned,
      added,
    };
  }

  test(
    "audits a write without a decision once, with its actor, action and repository",
    /** The approval stays usable for the enabled route. */
    async function auditMissingDecision() {
      const world = await openWorld();

      const { request, authority, added } = await publishAudited(world, {
        routes: [],
      });

      const { intent } = Result.getOrThrow(reviewPlan(request));

      const entries = await deniedEntries(database);

      expectEqual(added, 1);

      expectEqual(entries, [
        {
          actor_id: intent.actorId,
          action: intent.action,
          target: intent.destination.alias,
          event: "write",
          result: "denied",
          reason: "approval",
        },
      ]);

      const returned = await publish(world, request, authority);

      expectFields(returned, {
        result: "published",
        operationId: authority.grant,
      });
    },
  );

  /** Describe what a denied publication with unreadable access facts leaves. */
  type UnresolvedDenial = {
    /** Supply the end of the call. */
    readonly returned: Answer;

    /** Count the audit entries that the call added. */
    readonly added: number;

    /** Supply the denied entries of the audit. */
    readonly entries: unknown;

    /** List the writes that reached the host. */
    readonly writes: readonly unknown[];
  };

  /** Require a denied approval, one audit entry of an unresolved actor and no write. */
  function expectUnresolvedDenial({ returned, added, entries, writes }: UnresolvedDenial) {
    expectEqual(returned, {
      denied: "approval",
    });

    expectEqual(added, 1);

    expectEqual(entries, [
      {
        actor_id: "unresolved",
        action: "approval",
        target: "redacted",
        event: "retry",
        result: "denied",
        reason: "forbidden",
      },
    ]);

    expectEqual(writes, []);
  }

  test(
    "audits an unresolved actor when the access facts fail on an enabled route",
    /** Only a missing decision names the write. */
    async function auditUnreadableFacts() {
      const world = await openWorld();

      const { returned, added } = await publishAudited(world, {
        write: Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        ),
      });

      const entries = await deniedEntries(database);

      expectUnresolvedDenial({
        returned,
        added,
        entries,
        writes: world.forge.writes(),
      });
    },
  );

  /** Name both writes on both providers. */
  const audienceCases: readonly {
    /** Select the wire format. */
    readonly form: HostForm;

    /** Select the approved write. */
    readonly kind: WriteKind;
  }[] = [
    {
      form: "github",
      kind: "open",
    },
    {
      form: "github",
      kind: "update",
    },
    {
      form: "gitlab",
      kind: "open",
    },
    {
      form: "gitlab",
      kind: "update",
    },
  ];

  /** Describe how the readers of the target differ from the approved ones. */
  type ReaderChange = {
    /** Name the readers that the command was approved for. */
    readonly approved: Visibility;

    /** Name the readers that the host reports after the approval. */
    readonly present: Visibility;
  };

  const readerChanges: readonly ReaderChange[] = [
    {
      approved: "private",
      present: "public",
    },
    {
      approved: "private",
      present: "internal",
    },
    {
      approved: "public",
      present: "private",
    },
  ];

  /** Combine every change of the readers with every write on both providers. */
  function changedAudiences() {
    const combined: ((typeof audienceCases)[number] & ReaderChange)[] = [];

    for (const change of readerChanges) {
      for (const audienceCase of audienceCases) {
        combined.push({
          ...audienceCase,
          ...change,
        });
      }
    }

    return combined;
  }

  /** Describe what a caller saw of a command whose readers changed after the approval. */
  type OtherAudienceSight = {
    /** List the writes that reached the host. */
    readonly writes: readonly unknown[];

    /** Supply the end of the publication. */
    readonly returned: Answer;

    /** Supply the stored operations. */
    readonly rows: unknown;

    /** Supply the preview behind the publication. */
    readonly shown: unknown;

    /** Name the approved write. */
    readonly kind: WriteKind;

    /** Name the readers that the host reports now. */
    readonly present: Visibility;
  };

  /** Require a refusal without a write, and a preview that names the changed readers. */
  function expectRefusedAudience({
    writes,
    returned,
    rows,
    shown,
    kind,
    present,
  }: OtherAudienceSight) {
    expectUnsentRefusal(writes, returned, rows, "audience");

    expectFields(returned, {
      kind,
      effect: null,
    });

    expectFields(shown, {
      success: {
        refusal: "audience",
        visibility: present,
        tips: null,
        review: null,
      },
    });
  }

  test.each(changedAudiences())(
    "sends no $kind on $form once $approved readers became $present",
    /** The approved bytes name the earlier readers. */
    async function refuseOtherAudience({ form, kind, approved, present }) {
      const world = await openWorld(form);

      const request: ReviewRequest = {
        ...(await commandFor(world, kind)),
        visibility: approved,
      };

      world.forge.setVisibility(approved);

      const authority = await approve(request);

      world.forge.setVisibility(present);

      const returned = await publish(world, request, authority);

      const rows = await rowsOf("tessera_host_operations");

      const shown = await preview(world, request, authority);

      expectRefusedAudience({
        writes: world.forge.writes(),
        returned,
        rows,
        shown,
        kind,
        present,
      });
    },
  );

  /** Require a preview that names the public readers, and a publication for them. */
  function expectPublishedForPublic(shown: unknown, returned: Answer, { grant }: OwnerAuthority) {
    expectFields(shown, {
      success: {
        refusal: null,
        visibility: "public",
      },
    });

    expectFields(returned, {
      result: "published",
      operationId: grant,
    });
  }

  test.each(audienceCases)(
    "publishes a $kind on $form that names the present public readers",
    /** The control of the refused audience. */
    async function publishNamedAudience({ form, kind }) {
      const world = await openWorld(form);

      const request: ReviewRequest = {
        ...(await commandFor(world, kind)),
        visibility: "public",
      };

      world.forge.setVisibility("public");

      const authority = await approve(request);

      const shown = await preview(world, request, authority);

      const returned = await publish(world, request, authority);

      expectPublishedForPublic(shown, returned, authority);
    },
  );

  /** Open the target to everyone. */
  function becomePublic({ forge }: World) {
    return Effect.sync(
      /** Change what the host reports from now on. */
      function publishTarget() {
        forge.setVisibility("public");
      },
    );
  }

  /** Publish an approved command and run a step after the last read of its branch or review. */
  async function publishAcrossLastRead(
    { form, kind }: (typeof audienceCases)[number],
    during: (world: World) => Effect.Effect<void>,
  ) {
    const world = await openWorld(form);

    const request = await commandFor(world, kind);

    const authority = await approve(request);

    const timed = stepBeforeReaders(world, authority, during(world), lastReads[kind]);

    const returned = await publish(world, request, authority, {
      caller: timed.caller,
    });

    return {
      world,
      authority,
      returned,
      wasReached: timed.wasReached,
    };
  }

  // publishUnchangedAudience, with the same step and no change, is the control of this one.
  test.each(audienceCases)(
    "sends no $kind on $form when the target turns public after the last read",
    /** The readers of the target are read after its branches and reviews. */
    async function refuseLateAudience(audienceCase) {
      const { world, returned, wasReached } = await publishAcrossLastRead(
        audienceCase,
        becomePublic,
      );

      const rows = await rowsOf("tessera_host_operations");

      expectEqual(wasReached(), true);

      expectUnsentRefusal(world.forge.writes(), returned, rows, "audience");

      expectFields(returned, {
        kind: audienceCase.kind,
        effect: null,
      });
    },
  );

  /** Put another repository with the same readers at the approved path of the target. */
  function exchangeRepository({ forge }: World) {
    return Effect.sync(
      /** Change the repository that the host has at the path from now on. */
      function takePath() {
        forge.exchangeRepository();
      },
    );
  }

  // publishUnchangedAudience, with the same step and no change, is the control of this one as well.
  test.each(audienceCases)(
    "writes nothing for a $kind on $form when another repository takes the path after the last read",
    /** The report of the readers has to name the approved repository. */
    async function refuseOtherRepository(audienceCase) {
      const { world, returned, wasReached } = await publishAcrossLastRead(
        audienceCase,
        exchangeRepository,
      );

      const rows = await rowsOf("tessera_host_operations");

      expectEqual(wasReached(), true);

      expectUnsentRefusal(world.forge.writes(), returned, rows, "unreachable");

      expectFields(returned, {
        kind: audienceCase.kind,
        effect: null,
      });
    },
  );

  test.each(audienceCases)(
    "publishes a $kind on $form once when the readers stay after the last read",
    /** The same step runs at the same moment. The readers are the last read before the write. */
    async function publishUnchangedAudience(audienceCase) {
      const { world, authority, returned, wasReached } = await publishAcrossLastRead(
        audienceCase,
        changeNothing,
      );

      const requests = world.servers.first.requests();

      expectEqual(wasReached(), true);

      expectPublishedOnce(world.forge.writes(), returned, authority);

      expectEqual(readersWereReadLast(requests, reviewTarget.path), true);
    },
  );

  /**
   * Publish and preview a change that no type allows, observe what that left behind and only then
   * publish the known change under the same approval.
   */
  async function sendUndecodedThenDecoded(change: object) {
    const world = await openWorld();

    seedReview(world);

    const request = await updateRequest(world, {
      field: "title",
      value: "Keep the journal",
    });

    const authority = await approve(request);

    // The change keeps the form in which a caller without types would send it.
    const undecoded = Object.assign({}, request, {
      change,
    });

    const requestsBefore = world.servers.first.requests().length;

    const answer = await publish(world, undecoded, authority);

    const shown = await preview(world, undecoded, authority);

    const requestsAfter = world.servers.first.requests().length;

    const operations = await rowsOf("tessera_host_operations");

    const receipts = await rowsOf("tessera_review_requests");

    // A copy keeps the writes of this moment apart from the one of the known change.
    const writes = [...world.forge.writes()];

    const decoded = await publish(world, request, authority);

    return {
      answer,
      shown,
      requestsBefore,
      requestsAfter,
      operations,
      receipts,
      writes,
      decoded,
    };
  }

  /** Require a refusal before any request without a trace, and a published known change. */
  function expectRefusedUndecoded({
    answer,
    shown,
    requestsBefore,
    requestsAfter,
    operations,
    receipts,
    writes,
    decoded,
  }: Awaited<ReturnType<typeof sendUndecodedThenDecoded>>) {
    expectFields(answer, {
      result: "refused",
      reason: "form",
      operationId: null,
    });

    expectFields(shown, {
      success: {
        refusal: "form",
        visibility: null,
        text: null,
        tips: null,
        review: null,
      },
    });

    expectEqual(requestsAfter, requestsBefore);

    expectEqual(operations, []);

    expectEqual(receipts, []);

    expectEqual(writes, []);

    expectFields(decoded, {
      result: "published",
    });
  }

  test.each([
    {
      name: "an unknown field",
      change: {
        field: "state",
        value: "closed",
      },
    },
    {
      name: "an additional key",
      change: {
        field: "title",
        value: "Keep the journal",
        state: "closed",
      },
    },
  ])(
    "sends and stores nothing for a change with $name",
    /** The known change under the same approval is the control. */
    async function refuseUndecoded({ change }) {
      const observed = await sendUndecodedThenDecoded(change);

      expectRefusedUndecoded(observed);
    },
  );

  /** Hold the command of a test and the review whose page address changes. */
  type ShownCommand = {
    /** Number the review on the host. */
    readonly number: number;

    /** Supply the command that is previewed. */
    readonly request: ReviewRequest;
  };

  /** Select a review at this page address for a change of its title. */
  async function selectReviewAt(world: World, url: string): Promise<ShownCommand> {
    const number = seedReview(world);

    world.forge.change(number, {
      url,
    });

    const request = await updateRequest(world, {
      field: "title",
      value: "Keep the journal",
    });

    return {
      number,
      request,
    };
  }

  /** Leave a review of the same pair at this page address in the way of an opening. */
  async function blockOpeningAt(world: World, url: string): Promise<ShownCommand> {
    const number = world.forge.open({
      url,
    });

    return {
      number,
      request: openRequest(world),
    };
  }

  /** Preview a command while the page address is unclear, make it plain and preview again. */
  async function previewAcrossAddresses(
    inserted: string,
    arrange: (world: World, url: string) => Promise<ShownCommand>,
  ) {
    const world = await openWorld();

    const { origin } = world.servers.first;

    const { number, request } = await arrange(world, `${origin}/a${inserted}page`);

    const authority = await approve(request);

    const unclear = await preview(world, request, authority);

    const url = `${origin}/a-page`;

    world.forge.change(number, {
      url,
    });

    const clear = await preview(world, request, authority);

    return {
      unclear,
      clear,
      number,
      url,
    };
  }

  /** Require that only the unclear address leaves the selected review out of the preview. */
  function expectOmittedSelectedPage({
    unclear,
    clear,
    number,
    url,
  }: Awaited<ReturnType<typeof previewAcrossAddresses>>) {
    expectFields(unclear, {
      success: {
        review: null,
      },
    });

    expectFields(clear, {
      success: {
        review: {
          number,
          url,
        },
      },
    });
  }

  /** Require the same refusal at both addresses, and the review only at the plain one. */
  function expectOmittedPage({
    unclear,
    clear,
    number,
    url,
  }: Awaited<ReturnType<typeof previewAcrossAddresses>>) {
    expectFields(unclear, {
      success: {
        refusal: "exists",
        tips: {
          source: head,
          target: base,
        },
        review: null,
      },
    });

    expectFields(clear, {
      success: {
        refusal: "exists",
        review: {
          number,
          url,
        },
      },
    });
  }

  test.each(addressFlaws)(
    "previews no selected review whose page address has $flaw",
    /** The same review at a plain address is the control. */
    async function omitSelectedReviewPage({ inserted }) {
      const observed = await previewAcrossAddresses(inserted, selectReviewAt);

      expectOmittedSelectedPage(observed);
    },
  );

  test.each(addressFlaws)(
    "previews no review whose page address has $flaw",
    /** The same review at a plain address is the control. */
    async function omitPage({ inserted }) {
      const observed = await previewAcrossAddresses(inserted, blockOpeningAt);

      expectOmittedPage(observed);
    },
  );
}

/** Replace the transport with one that aborts once, after the answer for a chosen path. */
function abortingAfter(
  host: ReviewServices["host"],
  address: string,
  controller: AbortController,
): ReviewServices["host"] {
  const fetch = new Proxy(host.fetch, {
    /** Await the real answer, abort the call once, then return the answer. */
    async apply(target, self, parameters: [URL, RequestInit]) {
      const answer: unknown = await Reflect.apply(target, self, parameters);

      const [url] = parameters;

      if (url.pathname.endsWith(address)) {
        // A second abort of the same controller does nothing.
        controller.abort();
      }

      return answer;
    },
  });

  return {
    ...host,
    fetch,
  };
}

/** Require a call to reject. */
async function expectRejected(call: Promise<unknown>) {
  await expect(call).rejects.toBeDefined();
}

postgresSuite("review requests", testReviewRequests);
