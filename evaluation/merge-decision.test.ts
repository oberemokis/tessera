import { describe, expect, test } from "vitest";
import type { MergeAdoption, MergeReason, TargetRules } from "../policies/change-merge.ts";
import type { Review, Thread } from "../runtime/change-inspection.ts";
import type { GateResult } from "./change-gate.ts";
import {
  decideMerge,
  type MergeCandidate,
  type MergeView,
  sameCandidate,
} from "./merge-decision.ts";

const head = "a".repeat(40);

const olderHead = "b".repeat(40);

const targetTip = "c".repeat(40);

const otherCommit = "f".repeat(40);

const rulesDigest = "d".repeat(64);

const adoption: MergeAdoption = {
  projectId: "PROJECT-a",
  adapter: "forge",
  apiRoot: "https://git.example.test/api/v3",
  repositoryId: "101",
  principalId: "11",
  method: "merge",
  targetBranch: "main",
  checks: {
    candidate: {
      kind: "head",
    },
    checks: [
      {
        kind: "check",
        appId: "15368",
        name: "test",
      },
    ],
  },
  approvals: 1,
  resolvedDiscussions: true,
};

const twoApprovals: MergeAdoption = {
  ...adoption,
  approvals: 2,
};

const lenient: MergeAdoption = {
  ...adoption,
  resolvedDiscussions: false,
};

const enforced: TargetRules = {
  upToDate: true,
  checks: [
    {
      name: "test",
      producerId: "15368",
    },
  ],
  approvals: 2,
  resolvedDiscussions: true,
  methods: ["merge"],
  queue: false,
  bypass: "never",
  digest: rulesDigest,
};

/** Record one review of the present head by the account with this ID. */
function reviewBy(
  accountId: string,
  id: string,
  decision: Review["decision"],
  submittedAt: number | null = 1000,
): Review {
  return {
    citation: {
      instance: "forge",
      repositoryId: "101",
      kind: "review",
      id,
      revision: head,
      digest: "e".repeat(64),
    },
    author: {
      id: accountId,
      name: "reviewer",
    },
    decision,
    stale: false,
    submittedAt,
    body: "",
  };
}

const approval = reviewBy("21", "501", "approved");

const otherApproval = reviewBy("22", "502", "approved");

const requestedChanges = reviewBy("21", "503", "changesRequested");

/** Wrap reviews that were all read. */
function reviewsOf(...items: readonly Review[]): MergeView["reviews"] {
  return {
    coverage: "complete",
    items,
  };
}

/** Record one discussion with this state of resolution. */
function threadWith(resolved: boolean | null): Thread {
  const citation: Thread["citation"] = {
    instance: "forge",
    repositoryId: "101",
    kind: "threadComment",
    id: "601",
    revision: head,
    digest: "e".repeat(64),
  };

  return {
    citation,
    position: {
      path: "src/a.ts",
      line: 1,
      originalLine: 1,
      originalRevision: head,
      outdated: false,
    },
    resolved,
    comments: [
      {
        citation,
        author: {
          id: "21",
          name: "reviewer",
        },
        createdAt: 1000,
        updatedAt: 1000,
        body: "Please explain.",
      },
    ],
  };
}

/** Wrap discussions that were all read. */
function discussionsOf(...items: readonly Thread[]): MergeView["discussions"] {
  return {
    coverage: "complete",
    items,
  };
}

/** Write a result of the gate for this commit. */
function gateOf(status: GateResult["status"], sha: string = head): GateResult {
  return {
    status,
    sha,
    reasons: [],
    caveats: [],
  };
}

const sound: MergeView = {
  change: "7",
  state: "open",
  draft: false,
  mergeable: true,
  head,
  targetBranch: "main",
  targetTip,
  containsTip: true,
  reviews: reviewsOf(approval),
  discussions: discussionsOf(),
  gate: gateOf("passed"),
  rules: enforced,
};

const candidate: MergeCandidate = {
  change: "7",
  head,
  targetBranch: "main",
  targetTip,
  method: "merge",
  rulesDigest,
  reviews: ["501"],
};

/** Build the sound view with some fields replaced. */
function viewWith(changes: Partial<MergeView> = {}): MergeView {
  return {
    ...sound,
    ...changes,
  };
}

/** The decision returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Write the verdict of a refusal. */
function refused(reason: MergeReason) {
  return {
    ready: false,
    reason,
  };
}

/** Write the verdict of a candidate that these reviews approve. */
function ready(...reviews: readonly string[]) {
  return {
    ready: true,
    candidate: {
      ...candidate,
      reviews,
    },
  };
}

/** Name one change of the sound view that forbids the merge. */
type RefusedCase = {
  /** Name the change in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: MergeReason;

  /** Supply the change. */
  readonly changes: Partial<MergeView>;
};

/** Refuse for the reviews of this view. */
function unapproved(name: string, ...reviews: readonly Review[]): RefusedCase {
  return {
    name,
    reason: "review",
    changes: {
      reviews: reviewsOf(...reviews),
    },
  };
}

/** Name a view that the decision still accepts. */
type AcceptedCase = {
  /** Name the view in the case title. */
  readonly name: string;

  /** Supply the change of the sound view. */
  readonly changes: Partial<MergeView>;

  /** List the IDs of the approvals that the candidate names. */
  readonly reviews: readonly string[];
};

describe(
  "decideMerge",
  /** Judge one view of the change. */ function describeDecideMerge() {
    test(
      "give the candidate of a sound view",
      /** Every field of the candidate comes from the view or the decision. */
      function acceptSoundView() {
        expectValue(decideMerge(sound, adoption), {
          ready: true,
          candidate,
        });
      },
    );

    test.each<RefusedCase>([
      {
        name: "a merged change",
        reason: "mergedElsewhere",
        changes: {
          state: "merged",
        },
      },
      {
        name: "a closed change",
        reason: "closed",
        changes: {
          state: "closed",
        },
      },
      {
        name: "a draft",
        reason: "draft",
        changes: {
          draft: true,
        },
      },
      {
        name: "a change that now goes to another branch",
        reason: "notAdopted",
        changes: {
          targetBranch: "release",
        },
      },
      {
        name: "rules that can be bypassed",
        reason: "bypass",
        changes: {
          rules: {
            ...enforced,
            bypass: "possible",
          },
        },
      },
      {
        name: "rules that accept an outdated head",
        reason: "targetUnpinned",
        changes: {
          rules: {
            ...enforced,
            upToDate: false,
          },
        },
      },
      {
        name: "a conflict",
        reason: "conflict",
        changes: {
          mergeable: false,
        },
      },
      {
        name: "a merge that the host has not computed",
        reason: "unreachable",
        changes: {
          mergeable: null,
        },
      },
      {
        name: "a head without the tip of the target",
        reason: "behind",
        changes: {
          containsTip: false,
        },
      },
      unapproved("no review"),
      unapproved("requested changes", requestedChanges),
      unapproved("a comment as the only review", reviewBy("21", "501", "commented")),
      unapproved("a dismissed approval", reviewBy("21", "501", "dismissed")),
      unapproved("a pending review", reviewBy("21", "501", "pending", null)),
      unapproved("a stale approval", {
        ...approval,
        stale: true,
      }),
      // The head can move after the reviews were marked, so the reviewed commit counts too.
      unapproved("an approval of an older head", {
        ...approval,
        citation: {
          ...approval.citation,
          revision: olderHead,
        },
      }),
      unapproved("an approval of a deleted account", {
        ...approval,
        author: null,
      }),
      unapproved("requested changes of a deleted account beside an approval", otherApproval, {
        ...requestedChanges,
        author: null,
      }),
      unapproved(
        "requested changes of one account beside an approval",
        otherApproval,
        requestedChanges,
      ),
      unapproved("requested changes of an older head", otherApproval, {
        ...requestedChanges,
        stale: true,
        citation: {
          ...requestedChanges.citation,
          revision: olderHead,
        },
      }),
      unapproved(
        "requested changes after an approval of the same account",
        reviewBy("21", "504", "changesRequested", 2000),
        approval,
      ),
      unapproved(
        "requested changes before a comment of the same account",
        requestedChanges,
        reviewBy("21", "504", "commented", 2000),
      ),
      unapproved(
        "requested changes before a pending review of the same account",
        requestedChanges,
        reviewBy("21", "504", "pending", null),
      ),
      {
        name: "reviews that were read in part",
        reason: "unreachable",
        changes: {
          reviews: {
            coverage: "truncated",
            reason: "limit",
            items: [approval],
          },
        },
      },
      {
        name: "reviews that the account cannot read",
        reason: "unreachable",
        changes: {
          reviews: {
            coverage: "forbidden",
            items: [],
          },
        },
      },
      {
        name: "reviews that the host did not give",
        reason: "unreachable",
        changes: {
          reviews: {
            coverage: "unavailable",
            items: [],
          },
        },
      },
      {
        name: "an open discussion",
        reason: "discussion",
        changes: {
          discussions: discussionsOf(threadWith(true), threadWith(false)),
        },
      },
      {
        name: "required discussions that were read in part",
        reason: "unreachable",
        changes: {
          discussions: {
            coverage: "truncated",
            reason: "limit",
            items: [],
          },
        },
      },
      {
        name: "a failed gate",
        reason: "checks",
        changes: {
          gate: gateOf("failed"),
        },
      },
      {
        name: "an inconclusive gate",
        reason: "checks",
        changes: {
          gate: gateOf("inconclusive"),
        },
      },
      {
        name: "a gate that passed for another commit",
        reason: "checks",
        changes: {
          gate: gateOf("passed", otherCommit),
        },
      },
    ])(
      "refuses $name as $reason",
      /** One change of the sound view decides. */
      function refuseView({ reason, changes }) {
        expectValue(decideMerge(viewWith(changes), adoption), refused(reason));
      },
    );

    test.each<AcceptedCase>([
      {
        name: "requested changes that the same account replaced by an approval",
        changes: {
          // The newer review comes first, so the time and not the position decides.
          reviews: reviewsOf(reviewBy("21", "504", "approved", 2000), requestedChanges),
        },
        reviews: ["504"],
      },
      {
        name: "an approval before a comment of the same account",
        changes: {
          reviews: reviewsOf(approval, reviewBy("21", "504", "commented", 2000)),
        },
        reviews: ["501"],
      },
      {
        name: "a resolved discussion",
        changes: {
          discussions: discussionsOf(threadWith(true)),
        },
        reviews: ["501"],
      },
      {
        name: "a discussion whose state the host does not tell",
        changes: {
          discussions: discussionsOf(threadWith(null)),
        },
        reviews: ["501"],
      },
    ])(
      "accepts $name",
      /** The candidate names only the approvals that count. */
      function acceptView({ changes, reviews }) {
        expectValue(decideMerge(viewWith(changes), adoption), ready(...reviews));
      },
    );

    test(
      "accept discussions that the decision does not require to be resolved",
      /** Neither an open discussion nor a missing one refuses then. */
      function ignoreDiscussions() {
        const open = viewWith({
          discussions: discussionsOf(threadWith(false)),
        });

        const unread = viewWith({
          discussions: {
            coverage: "unavailable",
            items: [],
          },
        });

        expectValue(
          [decideMerge(open, lenient), decideMerge(unread, lenient)],
          [ready("501"), ready("501")],
        );
      },
    );

    test(
      "count one approval for each account",
      /** Two approvals of one account are not two approvals. */
      function countAccounts() {
        const once = viewWith({
          reviews: reviewsOf(approval, reviewBy("21", "504", "approved", 2000)),
        });

        const twice = viewWith({
          reviews: reviewsOf(otherApproval, approval),
        });

        expectValue(
          [decideMerge(once, twoApprovals), decideMerge(twice, twoApprovals)],
          [refused("review"), ready("501", "502")],
        );
      },
    );

    test(
      "let requested changes win over an approval of the same time",
      /** Neither order of the list decides. A newer approval is the control. */
      function breakTie() {
        const tied = reviewBy("21", "504", "approved");

        const newer = reviewBy("21", "504", "approved", 2000);

        const views = [
          viewWith({
            reviews: reviewsOf(requestedChanges, tied),
          }),
          viewWith({
            reviews: reviewsOf(tied, requestedChanges),
          }),
          viewWith({
            reviews: reviewsOf(requestedChanges, newer),
          }),
        ];

        /** Judge one order. */
        function judge(view: MergeView) {
          return decideMerge(view, adoption);
        }

        expectValue(views.map(judge), [refused("review"), refused("review"), ready("504")]);
      },
    );

    test(
      "need the time of every deciding review",
      /** A comment decides nothing, so it needs no time. */
      function requireTimes() {
        const untimedDecision = viewWith({
          reviews: reviewsOf(reviewBy("21", "501", "approved", null)),
        });

        const untimedComment = viewWith({
          reviews: reviewsOf(approval, reviewBy("22", "505", "commented", null)),
        });

        expectValue(
          [decideMerge(untimedDecision, adoption), decideMerge(untimedComment, adoption)],
          [refused("unreachable"), ready("501")],
        );
      },
    );

    test(
      "drop requested changes that a later dismissed approval replaced",
      /** Without the dismissed approval, the requested changes still block. */
      function keepReplacement() {
        const replaced = viewWith({
          reviews: reviewsOf(
            requestedChanges,
            reviewBy("21", "504", "dismissed", 2000),
            otherApproval,
          ),
        });

        const standing = viewWith({
          reviews: reviewsOf(requestedChanges, otherApproval),
        });

        expectValue(
          [decideMerge(replaced, adoption), decideMerge(standing, adoption)],
          [ready("502"), refused("review")],
        );
      },
    );

    test(
      "report the causes in their fixed order",
      /** A view with every cause is repaired from the front, one cause at a time. */
      function orderViewCauses() {
        const everyCause = viewWith({
          state: "merged",
          draft: true,
          targetBranch: "release",
          rules: {
            ...enforced,
            bypass: "possible",
          },
          mergeable: false,
          containsTip: false,
          reviews: reviewsOf(),
          discussions: discussionsOf(threadWith(false)),
          gate: gateOf("failed"),
        });

        const closed: MergeView = {
          ...everyCause,
          state: "closed",
        };

        const open: MergeView = {
          ...closed,
          state: "open",
        };

        const submitted: MergeView = {
          ...open,
          draft: false,
        };

        const adoptedTarget: MergeView = {
          ...submitted,
          targetBranch: "main",
        };

        const protectedTarget: MergeView = {
          ...adoptedTarget,
          rules: enforced,
        };

        const uncomputed: MergeView = {
          ...protectedTarget,
          mergeable: null,
        };

        const clean: MergeView = {
          ...uncomputed,
          mergeable: true,
        };

        const current: MergeView = {
          ...clean,
          containsTip: true,
        };

        const approved: MergeView = {
          ...current,
          reviews: reviewsOf(approval),
        };

        const discussed: MergeView = {
          ...approved,
          discussions: discussionsOf(),
        };

        const passed: MergeView = {
          ...discussed,
          gate: gateOf("passed"),
        };

        const views = [
          everyCause,
          closed,
          open,
          submitted,
          adoptedTarget,
          protectedTarget,
          uncomputed,
          clean,
          current,
          approved,
          discussed,
          passed,
        ];

        /** Judge one step of the repair. */
        function judge(view: MergeView) {
          return decideMerge(view, adoption);
        }

        expectValue(views.map(judge), [
          refused("mergedElsewhere"),
          refused("closed"),
          refused("draft"),
          refused("notAdopted"),
          refused("bypass"),
          refused("conflict"),
          refused("unreachable"),
          refused("behind"),
          refused("review"),
          refused("discussion"),
          refused("checks"),
          ready("501"),
        ]);
      },
    );
  },
);

/** Name one field in which the present candidate differs from the approved one. */
type MovedCase = {
  /** Name the field in the case title. */
  readonly name: string;

  /** Supply the difference. */
  readonly changes: Partial<MergeCandidate>;
};

const approved: MergeCandidate = {
  ...candidate,
  reviews: ["501", "502"],
};

describe(
  "sameCandidate",
  /** Compare the approved candidate with the present one. */ function describeSameCandidate() {
    test(
      "accept an equal candidate",
      /** Equal values count, not the identity of the objects. */
      function acceptEqual() {
        const current: MergeCandidate = {
          ...approved,
          reviews: ["501", "502"],
        };

        expectValue(sameCandidate(approved, current), true);
      },
    );

    test.each<MovedCase>([
      {
        name: "change",
        changes: {
          change: "8",
        },
      },
      {
        name: "head",
        changes: {
          head: olderHead,
        },
      },
      {
        name: "target branch",
        changes: {
          targetBranch: "release",
        },
      },
      {
        name: "tip of the target",
        changes: {
          targetTip: otherCommit,
        },
      },
      {
        name: "method",
        changes: {
          method: "squash",
        },
      },
      {
        name: "digest of the rules",
        changes: {
          rulesDigest: "0".repeat(64),
        },
      },
      {
        name: "review",
        changes: {
          reviews: ["501", "503"],
        },
      },
      {
        name: "number of reviews, with one fewer",
        changes: {
          reviews: ["501"],
        },
      },
      {
        name: "number of reviews, with one more",
        changes: {
          reviews: ["501", "502", "503"],
        },
      },
      {
        name: "order of reviews, which the decision sorts",
        changes: {
          reviews: ["502", "501"],
        },
      },
    ])(
      "differs by the $name",
      /** One difference counts in either direction. */
      function refuseMoved({ changes }) {
        const current: MergeCandidate = {
          ...approved,
          ...changes,
        };

        expectValue(
          [sameCandidate(approved, current), sameCandidate(current, approved)],
          [false, false],
        );
      },
    );
  },
);
