import { Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import { RepositoryBinding } from "../core/repository.ts";
import type { TextChange } from "../core/review-request.ts";
import { jsonDigest, sha256 } from "../digest.ts";
import type { ReviewOpening } from "../policies/review-request.ts";
import { reviewPlan, type OpenRequest, type UpdateRequest } from "./review-request.ts";

const sourceCommit = "a".repeat(40);

const targetCommit = "b".repeat(40);

const version = "d".repeat(64);

const destination = S.decodeUnknownSync(RepositoryBinding)({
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
  projectId: "PROJECT-journal",
  action: "repository.read",
  alias: "widgets",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: "18.6.0",
  repositoryId: "101",
  principalId: "11",
});

const fork = S.decodeUnknownSync(RepositoryBinding)({
  ...destination,
  alias: "fork-a",
  repositoryId: "102",
});

const elsewhere = S.decodeUnknownSync(RepositoryBinding)({
  ...fork,
  apiRoot: "https://other.example.test/api/v4",
});

const selected = S.decodeUnknownSync(RepositoryBinding)({
  ...destination,
  object: {
    kind: "change",
    number: 21,
    sourceRepositoryId: "102",
    targetRepositoryId: "101",
  },
});

const otherTarget = S.decodeUnknownSync(RepositoryBinding)({
  ...destination,
  object: {
    kind: "change",
    number: 21,
    sourceRepositoryId: "102",
    targetRepositoryId: "104",
  },
});

const otherSource = S.decodeUnknownSync(RepositoryBinding)({
  ...destination,
  object: {
    kind: "change",
    number: 21,
    sourceRepositoryId: "104",
    targetRepositoryId: "101",
  },
});

const opening: ReviewOpening = {
  title: "Add the journal",
  body: "First line\nSecond line",
  source: {
    ref: "feature",
    revision: sourceCommit,
  },
  target: {
    ref: "main",
    revision: targetCommit,
  },
  draft: true,
  head: "ref",
};

/** Ask to open the review of the fork, with some fields replaced. */
function openRequest(changes: Partial<OpenRequest> = {}): OpenRequest {
  return {
    projectId: "PROJECT-journal",
    actorId: "ACTOR-owner",
    requestId: "REQUEST-review",
    runId: "RUN-a",
    source: fork,
    destination,
    visibility: "private",
    kind: "open",
    opening,
    ...changes,
  };
}

/** Ask to open a review whose opening has some fields replaced. */
function openingWith(changes: Partial<ReviewOpening>) {
  return openRequest({
    opening: {
      ...opening,
      ...changes,
    },
  });
}

/** Ask to change the title of review 21, with some fields replaced. */
function updateRequest(changes: Partial<UpdateRequest> = {}): UpdateRequest {
  return {
    projectId: "PROJECT-journal",
    actorId: "ACTOR-owner",
    requestId: "REQUEST-review",
    runId: "RUN-a",
    source: fork,
    destination: selected,
    visibility: "private",
    kind: "update",
    targetRef: "main",
    version,
    change: {
      field: "title",
      value: "Keep the journal",
    },
    ...changes,
  };
}

/** Plan a request and decode the payload of a plan as text. */
function planned(request: OpenRequest | UpdateRequest) {
  /** Show the payload as the text that the approval covers. */
  function readable({ intent, payload, notices }: PlanOf) {
    return {
      intent,
      payload: new TextDecoder().decode(payload),
      notices,
    };
  }

  return Result.map(reviewPlan(request), readable);
}

/** Receive a successful plan. */
type PlanOf = Result.Result.Success<ReturnType<typeof reviewPlan>>;

/** Require the whole plan or the whole refusal. */
function expectPlan(actual: unknown, expected: unknown) {
  expect(actual).toStrictEqual(expected);
}

/** Require two different values, such as the digests of two payloads. */
function expectDifferent(first: unknown, second: unknown) {
  expect(first).not.toStrictEqual(second);
}

/** Require that the planning of a request throws. */
function expectDefect(plan: () => unknown) {
  expect(plan).toThrow();
}

/** Describe an opening and what its approval says about the source. */
type PlannedOpening = {
  /** Name the place of the source. */
  readonly place: string;

  /** Supply the source repository. */
  readonly source: RepositoryBinding;

  /** Receive the notices that the approval covers. */
  readonly notices: readonly string[];
};

const plannedOpenings: readonly PlannedOpening[] = [
  {
    place: "a fork",
    source: fork,
    notices: [
      "moving-head",
      "duplicate-race",
      "repository-by-name",
      "readers-can-change",
      "source-by-owner",
    ],
  },
  {
    place: "the target repository",
    source: destination,
    notices: ["moving-head", "duplicate-race", "repository-by-name", "readers-can-change"],
  },
];

test.each(plannedOpenings)(
  "plans the opening from $place that an approval covers",
  /** Compare the whole plan with a written one. */
  function planOpening({ source, notices }) {
    const payload = JSON.stringify({
      version: 2,
      action: "review.open",
      sourceRepository: source.repositoryId,
      sourceRef: "feature",
      sourceRevision: sourceCommit,
      targetRepository: "101",
      visibility: "private",
      targetRef: "main",
      targetRevision: targetCommit,
      title: "Add the journal",
      body: "First line\nSecond line",
      draft: true,
      head: "ref",
      notices,
    });

    const request = openRequest({
      source,
    });

    expectPlan(
      planned(request),
      Result.succeed({
        intent: {
          projectId: "PROJECT-journal",
          actorId: "ACTOR-owner",
          requestId: "REQUEST-review",
          runId: "RUN-a",
          action: "review.open",
          source,
          sourceRevision: sourceCommit,
          destination,
          locator: `review/${jsonDigest([source.repositoryId, "feature", "main"])}`,
          expected: null,
          candidate: sourceCommit,
          payloadDigest: sha256(payload),
        },
        payload,
        notices,
      }),
    );
  },
);

const textChanges: readonly TextChange[] = [
  {
    field: "title",
    value: "Keep the journal",
  },
  {
    field: "body",
    value: "Other line\nLast line",
  },
];

test.each(textChanges)(
  "plans a change of the $field that an approval covers",
  /** Compare the whole plan with a written one. */
  function planChange({ field, value }) {
    const notices = ["unconditional-edit", "repository-by-name", "readers-can-change"];

    const payload = JSON.stringify({
      version: 2,
      action: "review.update",
      targetRepository: "101",
      visibility: "private",
      number: 21,
      field,
      value,
      expected: version,
      notices,
    });

    const request = updateRequest({
      change: {
        field,
        value,
      },
    });

    expectPlan(
      planned(request),
      Result.succeed({
        intent: {
          projectId: "PROJECT-journal",
          actorId: "ACTOR-owner",
          requestId: "REQUEST-review",
          runId: "RUN-a",
          action: "review.update",
          source: fork,
          sourceRevision: null,
          destination: selected,
          locator: "review/21",
          expected: version,
          candidate: sha256(payload),
          payloadDigest: sha256(payload),
        },
        payload,
        notices,
      }),
    );
  },
);

test.each([
  {
    cause: "a title with a line break",
    reason: "text",
    refused: openingWith({
      title: "Add\nthe journal",
    }),
    accepted: openRequest(),
  },
  {
    cause: "a body with a marker",
    reason: "marker",
    refused: openingWith({
      body: `<!-- tessera-operation:${"f".repeat(64)} -->`,
    }),
    accepted: openRequest(),
  },
  {
    cause: "a title that starts as a draft",
    reason: "draft-prefix",
    refused: openingWith({
      title: "Draft: Add the journal",
    }),
    accepted: openRequest(),
  },
  {
    cause: "a source that is no branch name",
    reason: "ref",
    refused: openingWith({
      source: {
        ref: "refs/heads/feature",
        revision: sourceCommit,
      },
    }),
    accepted: openRequest(),
  },
  {
    cause: "a short commit",
    reason: "revision",
    refused: openingWith({
      source: {
        ref: "feature",
        revision: "a".repeat(7),
      },
    }),
    accepted: openRequest(),
  },
  {
    cause: "a head that must not move",
    reason: "immutable",
    refused: openingWith({
      head: "immutable",
    }),
    accepted: openRequest(),
  },
  {
    cause: "a change of the draft state",
    reason: "draft-change",
    refused: updateRequest({
      change: {
        field: "draft",
        value: false,
      },
    }),
    accepted: updateRequest(),
  },
  {
    cause: "a source at another API",
    reason: "source",
    refused: openRequest({
      source: elsewhere,
    }),
    accepted: openRequest(),
  },
  {
    cause: "the same branch of one repository",
    reason: "source",
    refused: openRequest({
      source: destination,
      opening: {
        ...opening,
        source: {
          ref: "main",
          revision: sourceCommit,
        },
      },
    }),
    accepted: openRequest({
      source: destination,
    }),
  },
  {
    cause: "a destination without a review",
    reason: "selection",
    refused: updateRequest({
      destination,
    }),
    accepted: updateRequest(),
  },
  {
    cause: "a review of another target repository",
    reason: "selection",
    refused: updateRequest({
      destination: otherTarget,
    }),
    accepted: updateRequest(),
  },
  {
    cause: "a review of another source repository",
    reason: "selection",
    refused: updateRequest({
      destination: otherSource,
    }),
    accepted: updateRequest(),
  },
])(
  "refuses a plan for $cause",
  /** Plan the unchanged request as the control. */
  function refusePlan({ reason, refused, accepted }) {
    expectPlan(Result.isSuccess(reviewPlan(accepted)), true);

    expectPlan(reviewPlan(refused), Result.fail(reason));
  },
);

/** Pass a change as undecoded data, which no type has checked. */
function undecodedChange(change: object) {
  return Object.assign({}, updateRequest(), {
    change,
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
  {
    name: "a title that is no string",
    change: {
      field: "title",
      value: true,
    },
  },
  {
    name: "a draft state that is no boolean",
    change: {
      field: "draft",
      value: "false",
    },
  },
])(
  "refuses a change with $name for its form",
  /** Refuse the change, and accept one of a known field. */
  function refuseForm({ change }) {
    const known = undecodedChange({
      field: "title",
      value: "Keep the journal",
    });

    expectPlan(Result.isSuccess(reviewPlan(known)), true);

    expectPlan(reviewPlan(undecodedChange(change)), Result.fail("form"));
  },
);

test.each(["public", "internal"] as const)(
  "plans another payload for %s readers",
  /** Compare both writes with their plans for private readers. */
  function planReaders(visibility) {
    for (const request of [openRequest(), updateRequest()]) {
      const other = {
        ...request,
        visibility,
      };

      expectDifferent(
        Result.getOrThrow(reviewPlan(other)).intent.payloadDigest,
        Result.getOrThrow(reviewPlan(request)).intent.payloadDigest,
      );
    }
  },
);

/** Receive the facts of a plan that tie it to one pair of branches and one content. */
function identityOf(opened: ReviewOpening) {
  const { intent } = Result.getOrThrow(
    reviewPlan(
      openRequest({
        opening: opened,
      }),
    ),
  );

  return {
    locator: intent.locator,
    payloadDigest: intent.payloadDigest,
  };
}

test(
  "keeps the locator for one pair of branches",
  /** Change the target commit and then the target branch. */
  function keepLocator() {
    const first = identityOf(opening);

    const moved = identityOf({
      ...opening,
      target: {
        ref: "main",
        revision: "e".repeat(40),
      },
    });

    const retargeted = identityOf({
      ...opening,
      target: {
        ref: "release",
        revision: targetCommit,
      },
    });

    expectPlan(moved.locator, first.locator);

    expectDifferent(moved.payloadDigest, first.payloadDigest);

    expectDifferent(retargeted.locator, first.locator);
  },
);

test(
  "throws for a request ID of another form",
  /** A request of the documented form is the control. */
  function rejectForeignId() {
    expectPlan(Result.isSuccess(reviewPlan(openRequest())), true);

    /** Plan a request whose ID has spaces. */
    function planForeignId() {
      return reviewPlan(
        openRequest({
          requestId: "not an id",
        }),
      );
    }

    expectDefect(planForeignId);
  },
);
