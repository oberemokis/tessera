import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { ReviewReason, SideName, Tips } from "../core/review-request.ts";
import {
  changeRefusal,
  gitlabRefusal,
  markBody,
  markerOf,
  openingRefusal,
  openRefusal,
  type ReviewChange,
  type ReviewOpening,
  type ReviewSide,
  type ReviewState,
  reviewVersion,
  splitMarker,
  staleSides,
  updateRefusal,
  type WrittenText,
} from "./review-request.ts";

const sourceCommit = "a".repeat(40);

const targetCommit = "b".repeat(40);

const movedCommit = "c".repeat(40);

const markerStart = "<!-- tessera-operation:";

/** Hash a text that a test writes out, independently of the code under test. */
function digestOf(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// The text of the design for the marker of operation OP-7.
const operationMarker = digestOf("tessera-review\nOP-7");

const comment = `<!-- tessera-operation:${operationMarker} -->`;

const otherComment = `<!-- tessera-operation:${"d".repeat(64)} -->`;

// The JSON array of the design for the base review.
const baseVersion = digestOf(
  '["PR_1",7,"Add search","Adds the index.",false,"open","200","feature/x","100","main"]',
);

const baseOpening: ReviewOpening = {
  source: {
    ref: "feature/x",
    revision: sourceCommit,
  },
  target: {
    ref: "main",
    revision: targetCommit,
  },
  title: "Add search",
  body: "Adds the index.",
  draft: false,
  head: "ref",
};

const baseReview: ReviewState = {
  id: "PR_1",
  number: 7,
  url: "https://git.example.test/owner/widgets/pull/7",
  authorId: "42",
  state: "open",
  draft: false,
  source: {
    repositoryId: "200",
    ref: "feature/x",
  },
  head: sourceCommit,
  target: {
    repositoryId: "100",
    ref: "main",
  },
  title: "Add search",
  body: "Adds the index.",
};

/** Build the valid opening with some fields replaced. */
function openingFor(changes: Partial<ReviewOpening> = {}): ReviewOpening {
  return {
    ...baseOpening,
    ...changes,
  };
}

/** Build the open review with some fields replaced. */
function reviewFor(changes: Partial<ReviewState> = {}): ReviewState {
  return {
    ...baseReview,
    ...changes,
  };
}

/** Name one side of an opening. */
function side(ref: string, revision: string): ReviewSide {
  return {
    ref,
    revision,
  };
}

/** Replace the name of the source branch. */
function fromBranch(ref: string): Partial<ReviewOpening> {
  return {
    source: side(ref, sourceCommit),
  };
}

/** Replace the name of the target branch. */
function intoBranch(ref: string): Partial<ReviewOpening> {
  return {
    target: side(ref, targetCommit),
  };
}

/** Replace the commit of the source branch. */
function fromCommit(revision: string): Partial<ReviewOpening> {
  return {
    source: side("feature/x", revision),
  };
}

/** Replace the commit of the target branch. */
function intoCommit(revision: string): Partial<ReviewOpening> {
  return {
    target: side("main", revision),
  };
}

/** The decision returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The two values differ. */
function expectDistinct(observed: string, other: string) {
  expect(observed).not.toBe(other);
}

/** The text does not contain the secret part. */
function expectOmitted(observed: string, secret: string) {
  expect(observed).not.toContain(secret);
}

/** Name one character that a reader of an approval cannot see. */
type UnseenCharacter = {
  /** Name the character in the case title. */
  readonly name: string;

  /** Supply the character. */
  readonly character: string;
};

const unseenCharacters: readonly UnseenCharacter[] = [
  {
    name: "a right-to-left override",
    character: "\u202e",
  },
  {
    name: "a zero-width space",
    character: "\u200b",
  },
  {
    name: "a soft hyphen",
    character: "\u00ad",
  },
  {
    name: "a tag character",
    character: "\u{e0041}",
  },
];

// The three kinds of white space that a body keeps.
const spacedBody = "a\r\nb\tc\nd";

/** Pair a refused opening with the nearest accepted one. */
type OpeningCase = {
  /** Name the cause in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: ReviewReason;

  /** Supply the changes that add the one cause. */
  readonly refused: Partial<ReviewOpening>;

  /** Supply the changes without that cause. */
  readonly accepted: Partial<ReviewOpening>;
};

/** Pair one refused branch name with an accepted one on the source side. */
function sourceName(name: string, ref: string, control = "feature/x"): OpeningCase {
  return {
    name,
    reason: "ref",
    refused: fromBranch(ref),
    accepted: fromBranch(control),
  };
}

/** Pair one refused title with an accepted one. */
function titled(
  name: string,
  reason: ReviewReason,
  refused: string,
  accepted: string,
): OpeningCase {
  return {
    name,
    reason,
    refused: {
      title: refused,
    },
    accepted: {
      title: accepted,
    },
  };
}

/** Pair one refused body with an accepted one. */
function bodied(
  name: string,
  reason: ReviewReason,
  refused: string,
  accepted: string,
): OpeningCase {
  return {
    name,
    reason,
    refused: {
      body: refused,
    },
    accepted: {
      body: accepted,
    },
  };
}

/** Hide one character in the title and in the body of an opening. */
function unseenInOpening({ name, character }: UnseenCharacter): readonly OpeningCase[] {
  return [
    titled(`a title with ${name}`, "text", `a${character}b`, "ab"),
    bodied(`a body with ${name}`, "text", `a${character}b`, "ab"),
  ];
}

describe(
  "openingRefusal",
  /** Judge the form of an opening. */ function describeOpeningRefusal() {
    test.each<OpeningCase>([
      sourceName("a source branch with refs/heads/", "refs/heads/feature/x"),
      sourceName("a source branch with two dots", "a..b"),
      sourceName("a source branch with a leading hyphen", "-x"),
      sourceName("an empty source branch", ""),
      sourceName("a source branch ending in .lock", "x.lock", "release-1.2"),
      sourceName("a source branch with a space", "a b"),
      sourceName("a source branch with an owner", "owner:main"),
      {
        name: "a target branch with two dots",
        reason: "ref",
        refused: intoBranch("a..b"),
        accepted: intoBranch("release-1.2"),
      },
      {
        name: "an abbreviated source commit",
        reason: "revision",
        refused: fromCommit("abc1234"),
        accepted: fromCommit(sourceCommit),
      },
      {
        name: "an upper-case source commit",
        reason: "revision",
        refused: fromCommit("A".repeat(40)),
        accepted: fromCommit(sourceCommit),
      },
      {
        name: "a source commit of 41 digits",
        reason: "revision",
        refused: fromCommit("a".repeat(41)),
        accepted: fromCommit("a".repeat(64)),
      },
      {
        name: "an abbreviated target commit",
        reason: "revision",
        refused: intoCommit("bbbbbbb"),
        accepted: intoCommit("b".repeat(64)),
      },
      {
        name: "an immutable head",
        reason: "immutable",
        refused: {
          head: "immutable",
        },
        accepted: {
          head: "ref",
        },
      },
      titled("an empty title", "text", "", "x"),
      titled("a title of spaces", "text", "   ", " x "),
      titled("a title with a line break", "text", "a\nb", "a b"),
      titled("a title with a line separator", "text", "a\u2028b", "a b"),
      titled("a title with a paragraph separator", "text", "a\u2029b", "a b"),
      titled("a title with a tab", "text", "a\tb", "a b"),
      titled("a title with NUL", "text", "a\u0000b", "ab"),
      titled("a title with DEL", "text", "a\u007fb", "ab"),
      titled("a title with a lone surrogate", "text", "a\ud800b", "a\ud83d\ude80b"),
      titled("a title of 257 units", "text", "t".repeat(257), "t".repeat(256)),
      bodied("a body with NUL", "text", "a\u0000b", ""),
      bodied("a body with ESC", "text", "a\u001bb", "a\tb\nc\r\nd"),
      bodied("a body with a lone surrogate", "text", "a\udc00b", "a\ud83d\ude80b"),
      bodied("a body with a lone CR", "text", "a\rb", "a\r\nb"),
      bodied("a body with CR CR LF", "text", "a\r\r\nb", "a\r\n\r\nb"),
      bodied("a body ending in CR", "text", "a\r", "a\r\n"),
      bodied("a body of 60 001 units", "text", "b".repeat(60_001), "b".repeat(60_000)),
      bodied("a marker at the start", "marker", `${comment}\ntext`, "<!-- note -->\ntext"),
      bodied("a marker in the middle", "marker", `a ${markerStart} b`, "a <!-- note --> b"),
      bodied("a marker at the end", "marker", `text\n\n${comment}`, "text\n\n<!-- note -->"),
      titled("a Draft: prefix", "draft-prefix", "Draft: x", "Drafting rules"),
      titled("a draft: prefix", "draft-prefix", "draft:x", "Fix draft: x"),
      titled("a spaced DRAFT: prefix", "draft-prefix", " DRAFT: x", "wipe the cache"),
      titled("a [Draft] prefix", "draft-prefix", "[Draft] x", "Drafting rules"),
      titled("a (draft) prefix", "draft-prefix", "(draft) x", "Fix draft: x"),
      titled("a WIP: prefix", "draft-prefix", "WIP: x", "wipe the cache"),
      titled("a [wip] prefix", "draft-prefix", "[wip] x", "Show <b> \ud83d\ude80"),
      titled("a title of only a zero-width space", "text", "\u200b", "x"),
      ...unseenCharacters.flatMap(unseenInOpening),
    ])(
      "refuses $name as $reason and accepts its neighbour",
      /** Only the one cause decides between the reason and no reason. */
      function refuseOpening({ reason, refused, accepted }) {
        expectValue(
          [openingRefusal(openingFor(refused)), openingRefusal(openingFor(accepted))],
          [reason, undefined],
        );
      },
    );

    test(
      "accept a body with CR LF, a tab and a line break",
      /** A reader sees the effect of each of them. */
      function acceptSpacedBody() {
        const opening = openingFor({
          body: spacedBody,
        });

        const refusal = openingRefusal(opening);

        expectValue(refusal, undefined);
      },
    );

    test(
      "accept an opening that starts as a draft",
      /** The draft flag is not a cause of refusal. */
      function acceptDraft() {
        expectValue(
          openingRefusal(
            openingFor({
              draft: true,
            }),
          ),
          undefined,
        );
      },
    );

    test(
      "report the causes in their fixed order",
      /** One opening with every cause is repaired from the front, one cause at a time. */
      function orderOpeningCauses() {
        const everyCause = openingFor({
          source: side("a..b", sourceCommit),
          target: side("main", "abc"),
          head: "immutable",
          title: "Draft: a\nb",
          body: comment,
        });

        const namedRefs: ReviewOpening = {
          ...everyCause,
          source: baseOpening.source,
        };

        const completeCommits: ReviewOpening = {
          ...namedRefs,
          target: baseOpening.target,
        };

        const movingHead: ReviewOpening = {
          ...completeCommits,
          head: "ref",
        };

        const plainText: ReviewOpening = {
          ...movingHead,
          title: "Draft: ab",
        };

        const unmarked: ReviewOpening = {
          ...plainText,
          body: "text",
        };

        expectValue(
          [
            openingRefusal(everyCause),
            openingRefusal(namedRefs),
            openingRefusal(completeCommits),
            openingRefusal(movingHead),
            openingRefusal(plainText),
            openingRefusal(unmarked),
            openingRefusal(openingFor()),
          ],
          ["ref", "revision", "immutable", "text", "marker", "draft-prefix", undefined],
        );
      },
    );
  },
);

/** Pair a refused change with the nearest accepted one. */
type ChangeCase = {
  /** Name the cause in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: ReviewReason;

  /** Supply the change with the one cause. */
  readonly refused: ReviewChange;

  /** Supply the change without that cause. */
  readonly accepted: ReviewChange;
};

/** Change the title. */
function newTitle(value: string): ReviewChange {
  return {
    field: "title",
    value,
  };
}

/** Change the body. */
function newBody(value: string): ReviewChange {
  return {
    field: "body",
    value,
  };
}

/** Change the draft state. */
function newDraft(value: boolean): ReviewChange {
  return {
    field: "draft",
    value,
  };
}

/** Pair a change of one text that hides a character with the change that shows it all. */
function unseenChange(name: string, refused: ReviewChange, accepted: ReviewChange): ChangeCase {
  return {
    name,
    reason: "text",
    refused,
    accepted,
  };
}

/** Hide one character in a new title and in a new body. */
function unseenInChange({ name, character }: UnseenCharacter): readonly ChangeCase[] {
  return [
    unseenChange(`a new title with ${name}`, newTitle(`a${character}b`), newTitle("ab")),
    unseenChange(`a new body with ${name}`, newBody(`a${character}b`), newBody("ab")),
  ];
}

describe(
  "changeRefusal",
  /** Judge the form of a change. */ function describeChangeRefusal() {
    test.each<ChangeCase>([
      {
        name: "a change to a draft",
        reason: "draft-change",
        refused: newDraft(true),
        accepted: newTitle("x"),
      },
      {
        name: "a change to a ready review",
        reason: "draft-change",
        refused: newDraft(false),
        accepted: newBody("x"),
      },
      {
        name: "an empty title",
        reason: "text",
        refused: newTitle(""),
        accepted: newTitle("x"),
      },
      {
        name: "a body with ESC",
        reason: "text",
        refused: newBody("a\u001bb"),
        accepted: newBody("a\tb"),
      },
      {
        name: "a new body with a lone CR",
        reason: "text",
        refused: newBody("a\rb"),
        accepted: newBody("a\r\nb"),
      },
      {
        name: "a new body with CR CR LF",
        reason: "text",
        refused: newBody("a\r\r\nb"),
        accepted: newBody("a\r\n\r\nb"),
      },
      {
        name: "a new body ending in CR",
        reason: "text",
        refused: newBody("a\r"),
        accepted: newBody("a\r\n"),
      },
      {
        name: "a body with a marker",
        reason: "marker",
        refused: newBody(comment),
        accepted: newBody("<!-- note -->"),
      },
      {
        name: "a title with a draft prefix",
        reason: "draft-prefix",
        refused: newTitle("Draft: x"),
        accepted: newBody("Draft: x"),
      },
      unseenChange("a new title of only a zero-width space", newTitle("\u200b"), newTitle("x")),
      ...unseenCharacters.flatMap(unseenInChange),
    ])(
      "refuses $name as $reason and accepts its neighbour",
      /** Only the one cause decides between the reason and no reason. */
      function refuseChange({ reason, refused, accepted }) {
        expectValue([changeRefusal(refused), changeRefusal(accepted)], [reason, undefined]);
      },
    );

    test(
      "accept a new body with CR LF, a tab and a line break",
      /** A reader sees the effect of each of them. */
      function acceptSpacedChange() {
        const change = newBody(spacedBody);

        const refusal = changeRefusal(change);

        expectValue(refusal, undefined);
      },
    );

    test(
      "accept a title that contains the marker text",
      /** A title is no comment of a body. */
      function acceptMarkerInTitle() {
        expectValue(changeRefusal(newTitle(`Explain ${markerStart}`)), undefined);
      },
    );
  },
);

/** Pair a text that GitLab would interpret with the nearest one that it only shows. */
type InterpretedCase = {
  /** Name the cause in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: ReviewReason;

  /** Supply the write with the one cause. */
  readonly refused: WrittenText;

  /** Supply the write without that cause. */
  readonly accepted: WrittenText;
};

/** Open a review with this body. */
function openedWith(body: string): WrittenText {
  return {
    kind: "open",
    opening: {
      title: "Add search",
      body,
    },
  };
}

/** Replace the body of a review. */
function rewrittenTo(value: string): WrittenText {
  return {
    kind: "update",
    change: {
      field: "body",
      value,
    },
  };
}

/** Replace the title of a review. */
function retitledTo(value: string): WrittenText {
  return {
    kind: "update",
    change: {
      field: "title",
      value,
    },
  };
}

describe(
  "gitlabRefusal",
  /** Judge a text that GitLab would interpret. */ function describeGitlabRefusal() {
    test.each<InterpretedCase>([
      {
        name: "a new review whose body is a command",
        reason: "text",
        refused: openedWith("/approve"),
        accepted: openedWith("approve"),
      },
      {
        name: "a new review with a command in the last line",
        reason: "text",
        refused: openedWith("Adds the index.\n\n/target_branch main"),
        accepted: openedWith("Adds the index.\n\nSee docs/target_branch main"),
      },
      {
        name: "a new review with a command behind a carriage return",
        reason: "text",
        refused: openedWith("Adds the index.\r\n/merge"),
        accepted: openedWith("Adds the index.\r\n// merge"),
      },
      {
        name: "a new review with an indented command",
        reason: "text",
        refused: openedWith("Adds the index.\n \t/Merge"),
        accepted: openedWith("Adds the index.\n \t/ Merge"),
      },
      {
        name: "a new review with a command in a code block",
        reason: "text",
        refused: openedWith("```\n/close\n```"),
        accepted: openedWith("```\n1/close\n```"),
      },
      {
        name: "a new body with a command",
        reason: "text",
        refused: rewrittenTo("First\n/label ~bug"),
        accepted: rewrittenTo("First\n~bug /label"),
      },
      {
        name: "a new title",
        reason: "draft-change",
        refused: retitledTo("Add search"),
        accepted: rewrittenTo("Add search"),
      },
    ])(
      "refuses $name as $reason and accepts its neighbour",
      /** Only the one cause decides between the reason and no reason. */
      function refuseInterpreted({ reason, refused, accepted }) {
        expectValue([gitlabRefusal(refused), gitlabRefusal(accepted)], [reason, undefined]);
      },
    );
  },
);

/** Build the tips of both branches. */
function tipsOf(
  source:
    /** The source branch is at this commit. */
    | string
    /** The source branch is absent. */
    | null,
  target:
    /** The target branch is at this commit. */
    | string
    /** The target branch is absent. */
    | null,
): Tips {
  return {
    source,
    target,
  };
}

const approvedTips = tipsOf(sourceCommit, targetCommit);

const openReview = reviewFor();

const closedReview = reviewFor({
  state: "closed",
});

const mergedReview = reviewFor({
  state: "merged",
});

const elsewhereReview = reviewFor({
  target: {
    repositoryId: "100",
    ref: "release-1.2",
  },
});

/** Describe the present facts of one opening. */
type OpenFacts = {
  /** Supply the present commits. */
  readonly tips: Tips;

  /** Supply the reviews of the source branch. */
  readonly reviews: readonly ReviewState[];
};

/** Pair refused facts with accepted ones. */
type OpenCase = {
  /** Name the cause in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: ReviewReason;

  /** Supply the facts with the cause. */
  readonly refused: OpenFacts;

  /** Supply the facts without it. */
  readonly accepted: OpenFacts;
};

/** Pair the facts of the approved tips and no review with refused facts. */
function againstClear(name: string, reason: ReviewReason, refused: OpenFacts): OpenCase {
  return {
    name,
    reason,
    refused,
    accepted: {
      tips: approvedTips,
      reviews: [],
    },
  };
}

/** Keep the approved tips and add reviews. */
function proposed(...reviews: readonly ReviewState[]): OpenFacts {
  return {
    tips: approvedTips,
    reviews,
  };
}

/** Replace the tips and keep no review. */
function moved(tips: Tips): OpenFacts {
  return {
    tips,
    reviews: [],
  };
}

/** Compare the approved opening with these facts. */
function judgeOpening({ tips, reviews }: OpenFacts) {
  return openRefusal(openingFor(), tips, reviews);
}

describe(
  "openRefusal",
  /** Judge an opening against the host. */ function describeOpenRefusal() {
    test.each<OpenCase>([
      againstClear("another source tip", "head-moved", moved(tipsOf(movedCommit, targetCommit))),
      againstClear("an absent source", "head-moved", moved(tipsOf(null, targetCommit))),
      againstClear("another target tip", "target-moved", moved(tipsOf(sourceCommit, movedCommit))),
      againstClear("an absent target", "target-moved", moved(tipsOf(sourceCommit, null))),
      againstClear("two moved tips", "head-moved", moved(tipsOf(movedCommit, movedCommit))),
      againstClear("one open review", "exists", proposed(openReview)),
      {
        name: "two open reviews",
        reason: "ambiguous",
        refused: proposed(openReview, openReview),
        accepted: proposed(closedReview, mergedReview),
      },
      againstClear("a moved head with an open review", "head-moved", {
        tips: tipsOf(movedCommit, targetCommit),
        reviews: [openReview],
      }),
    ])(
      "refuses $name as $reason",
      /** Only the cause decides between the reason and no reason. */
      function refuseOpen({ reason, refused, accepted }) {
        expectValue([judgeOpening(refused), judgeOpening(accepted)], [reason, undefined]);
      },
    );

    /** Name reviews that do not stand in the way. */
    type IgnoredCase = {
      /** Name the reviews in the case title. */
      readonly name: string;

      /** Supply the reviews of the source branch. */
      readonly reviews: readonly ReviewState[];
    };

    test.each<IgnoredCase>([
      {
        name: "no review",
        reviews: [],
      },
      {
        name: "a closed review",
        reviews: [closedReview],
      },
      {
        name: "a merged review",
        reviews: [mergedReview],
      },
      {
        name: "an open review to another branch",
        reviews: [elsewhereReview],
      },
    ])(
      "accepts the approved tips with $name",
      /** Only open reviews to the target branch count. */
      function acceptOpen({ reviews }) {
        expectValue(judgeOpening(proposed(...reviews)), undefined);
      },
    );
  },
);

/** Judge a change of the base review as approved for account 42. */
function judgeUpdate(review: ReviewState) {
  return updateRefusal(
    {
      targetRef: "main",
      version: baseVersion,
    },
    "42",
    review,
  );
}

/** Name one difference of the present review from the approved one. */
type UpdateCase = {
  /** Name the difference in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: ReviewReason;

  /** Supply the difference. */
  readonly changes: Partial<ReviewState>;
};

describe(
  "updateRefusal",
  /** Judge a change against the host. */ function describeUpdateRefusal() {
    test.each<UpdateCase>([
      {
        name: "a closed review",
        reason: "closed",
        changes: {
          state: "closed",
        },
      },
      {
        name: "a merged review",
        reason: "closed",
        changes: {
          state: "merged",
        },
      },
      {
        name: "another target branch",
        reason: "retargeted",
        changes: {
          target: {
            repositoryId: "100",
            ref: "release-1.2",
          },
        },
      },
      {
        name: "another author",
        reason: "foreign",
        changes: {
          authorId: "43",
        },
      },
      {
        name: "an unknown author",
        reason: "foreign",
        changes: {
          authorId: null,
        },
      },
      {
        name: "another title",
        reason: "changed",
        changes: {
          title: "Add a search",
        },
      },
      {
        name: "another body",
        reason: "changed",
        changes: {
          body: "Edited by a person.",
        },
      },
      {
        name: "another draft state",
        reason: "changed",
        changes: {
          draft: true,
        },
      },
      {
        name: "another source repository",
        reason: "changed",
        changes: {
          source: {
            repositoryId: "201",
            ref: "feature/x",
          },
        },
      },
      {
        name: "a deleted source repository",
        reason: "changed",
        changes: {
          source: {
            repositoryId: null,
            ref: "feature/x",
          },
        },
      },
    ])(
      "refuses $name as $reason",
      /** The unchanged review beside it is accepted. */
      function refuseUpdate({ reason, changes }) {
        expectValue(
          [judgeUpdate(reviewFor(changes)), judgeUpdate(reviewFor())],
          [reason, undefined],
        );
      },
    );

    test(
      "accept a review that only received a push",
      /** The head is no part of the approved text. */
      function acceptPushedReview() {
        expectValue(
          judgeUpdate(
            reviewFor({
              head: movedCommit,
            }),
          ),
          undefined,
        );
      },
    );

    test(
      "report the causes in their fixed order",
      /** One review with all four causes is repaired from the front. */
      function orderUpdateCauses() {
        const everyCause = reviewFor({
          state: "closed",
          target: {
            repositoryId: "100",
            ref: "release-1.2",
          },
          authorId: "43",
          title: "Edited",
        });

        const reopened: ReviewState = {
          ...everyCause,
          state: "open",
        };

        const retargetedBack: ReviewState = {
          ...reopened,
          target: baseReview.target,
        };

        const owned: ReviewState = {
          ...retargetedBack,
          authorId: "42",
        };

        expectValue(
          [
            judgeUpdate(everyCause),
            judgeUpdate(reopened),
            judgeUpdate(retargetedBack),
            judgeUpdate(owned),
            judgeUpdate(reviewFor()),
          ],
          ["closed", "retargeted", "foreign", "changed", undefined],
        );
      },
    );
  },
);

describe(
  "reviewVersion",
  /** Summarize an approved review. */ function describeReviewVersion() {
    test(
      "digest the listed fields in their fixed order",
      /** The format of the version does not change unnoticed. */
      function pinVersionFormat() {
        expectValue(reviewVersion(reviewFor()), baseVersion);
      },
    );

    /** Name a difference that the version leaves out. */
    type OmittedCase = {
      /** Name the field in the case title. */
      readonly name: string;

      /** Supply the difference. */
      readonly changes: Partial<ReviewState>;
    };

    test.each<OmittedCase>([
      {
        name: "head",
        changes: {
          head: movedCommit,
        },
      },
      {
        name: "address",
        changes: {
          url: "https://git.example.test/other",
        },
      },
      {
        name: "author",
        changes: {
          authorId: null,
        },
      },
    ])(
      "leaves the $name out of the version",
      /** The digest stays the written-out one. */
      function omitFromVersion({ changes }) {
        expectValue(reviewVersion(reviewFor(changes)), baseVersion);
      },
    );

    test(
      "distinguish exchanged title and body",
      /** The position of a text is part of the version. */
      function distinguishExchangedTexts() {
        const exchanged = reviewFor({
          title: baseReview.body,
          body: baseReview.title,
        });

        expectDistinct(reviewVersion(exchanged), reviewVersion(reviewFor()));
      },
    );
  },
);

/** Name present tips and the sides that they make stale. */
type StaleCase = {
  /** Name the movement in the case title. */
  readonly name: string;

  /** Supply the present commits. */
  readonly tips: Tips;

  /** List the expected sides. */
  readonly stale: readonly SideName[];
};

describe(
  "staleSides",
  /** Name the moved sides. */ function describeStaleSides() {
    test.each<StaleCase>([
      {
        name: "no moved side",
        tips: approvedTips,
        stale: [],
      },
      {
        name: "a moved source",
        tips: tipsOf(movedCommit, targetCommit),
        stale: ["source"],
      },
      {
        name: "a moved target",
        tips: tipsOf(sourceCommit, movedCommit),
        stale: ["target"],
      },
      {
        name: "two moved sides",
        tips: tipsOf(movedCommit, movedCommit),
        stale: ["source", "target"],
      },
      {
        name: "an absent source",
        tips: tipsOf(null, targetCommit),
        stale: ["source"],
      },
      {
        name: "an absent target",
        tips: tipsOf(sourceCommit, null),
        stale: ["target"],
      },
    ])(
      "lists the stale sides for $name",
      /** The source comes before the target. */
      function listStaleSides({ tips, stale }) {
        expectValue(
          staleSides(
            {
              source: sourceCommit,
              target: targetCommit,
            },
            tips,
          ),
          stale,
        );
      },
    );
  },
);

/** Name a body that a test marks or splits. */
type BodyCase = {
  /** Name the body in the case title. */
  readonly name: string;

  /** Supply the body. */
  readonly body: string;
};

describe(
  "markers",
  /** Mark a body and take the mark off. */ function describeMarkers() {
    test(
      "derive a marker that hides the operation ID",
      /** The marker is the digest of the text of the design. */
      function deriveMarker() {
        const marker = markerOf("OP-7");

        expectValue(marker, operationMarker);

        expectOmitted(marker, "OP-7");
      },
    );

    test(
      "add the comment behind a body and alone for an empty body",
      /** The separator is one empty line. */
      function addComment() {
        expectValue(
          [markBody("Adds the index.", "OP-7"), markBody("", "OP-7")],
          [`Adds the index.\n\n${comment}`, comment],
        );
      },
    );

    test.each<BodyCase>([
      {
        name: "an empty body",
        body: "",
      },
      {
        name: "one line",
        body: "One line",
      },
      {
        name: "a body with CRLF",
        body: "a\r\nb",
      },
      {
        name: "a body ending in a line break",
        body: "ends\n",
      },
      {
        name: "a body ending in blank lines",
        body: "ends\n\n\n",
      },
    ])(
      "returns $name and its marker after a round trip",
      /** Splitting a marked body restores every character. */
      function roundTripBody({ body }) {
        expectValue(splitMarker(markBody(body, "OP-7")), {
          body,
          marker: operationMarker,
        });
      },
    );

    test.each<BodyCase>([
      {
        name: "no comment",
        body: "Adds the index.\n",
      },
      {
        name: "a marker that is not at the end",
        body: `a\n\n${comment}\nb`,
      },
      {
        name: "a marker of 63 digits",
        body: `a\n\n<!-- tessera-operation:${"d".repeat(63)} -->`,
      },
      {
        name: "an upper-case marker",
        body: `a\n\n<!-- tessera-operation:${"D".repeat(64)} -->`,
      },
      {
        name: "another comment at the end",
        body: `a\n\n${comment}\n\n<!-- note -->`,
      },
    ])(
      "keeps a body with $name unchanged",
      /** Without the exact comment at the end there is no marker. */
      function keepUnmarkedBody({ body }) {
        expectValue(splitMarker(body), {
          body,
          marker: null,
        });
      },
    );

    test(
      "ignore white space behind the comment",
      /** A host can add line breaks behind the body. */
      function ignoreTrailingSpace() {
        expectValue(splitMarker(`a\n\n${comment} \r\n\n`), {
          body: "a",
          marker: operationMarker,
        });
      },
    );

    test(
      "take only the last of two comments",
      /** The first comment stays in the body. */
      function takeLastComment() {
        expectValue(splitMarker(`a\n\n${otherComment}\n\n${comment}`), {
          body: `a\n\n${otherComment}`,
          marker: operationMarker,
        });
      },
    );
  },
);
