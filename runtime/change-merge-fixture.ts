import { Effect, Option, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { jsonDigest, sha256 } from "../digest.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type {
  EnforcedCheck,
  MergeAdoption,
  MergeMethod,
  TargetRules,
} from "../policies/change-merge.ts";
import { accounts, apps, commits } from "./change-inspection-fixture.ts";
import type {
  MergeCommit,
  MergedChange,
  MergeProvider,
  MergeState,
  MergeTerms,
} from "./change-merge.ts";
import { githubMerge } from "./github-merge.ts";
import {
  readReport,
  repositoryFailure,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryHost,
  type WriteRequest,
} from "./repository-host.ts";
import {
  firstSite,
  routes,
  sampleNumber,
  success,
  type Answer,
  type LoopbackServer,
  type ReceivedRequest,
  type repositoryServers,
} from "./repository-host-fixture.ts";
import { reviewTarget, type ReviewSite, type WriteMode } from "./review-request-fixture.ts";

/** Select the wire format of the host that merges the change. */
export type MergeForm =
  /** The host answers like GitHub. */
  | "github"
  /** The host answers in a form of this fixture, which stands for no real product. */
  | "controlled";

/** Name the repository that contains the change. It is the sample repository of every server. */
export const mergeSite: ReviewSite = reviewTarget;

/** Identify the only change of the host. */
export const mergeChange = String(sampleNumber);

/** Name the branch that receives the change and the one that the change comes from. */
export const mergeBranches = {
  target: "main",
  source: "feature/seven",
} as const;

/** Name the commit of each branch before a test moves it. The head contains the target. */
export const mergeRevisions = {
  target: commits.targetTip,
  head: commits.head,
} as const;

/** Name the check that the host requires. Its application runs no workflow. */
export const mergeCheck = {
  name: "scan",
  producerId: String(apps.scanner.id),
};

/** Hold one review of the change. */
export type HostReview = {
  /** Identify the account that wrote the review. */
  readonly accountId: string;

  /** Say what the review decides. The newest one of an account replaces the earlier ones. */
  readonly decision:
    /** The account agrees with the change. */
    | "approved"
    /** The account asks for changes. */
    | "changesRequested"
    /** The host or a person withdrew the review. */
    | "dismissed";
};

/** Hold one result that an application reported for a commit. */
export type CheckReport = {
  /** Supply the exact name of the check. */
  readonly name: string;

  /** Identify the application that reported the result. */
  readonly producerId: string;

  /** Say how the check ended. */
  readonly conclusion:
    /** The check passed. */
    | "success"
    /** The check failed. */
    | "failure"
    /** The check has not completed. */
    | null;
};

/** Hold the change as the host stores it. */
export type ForgeChange = {
  /** Supply the number within the repository. */
  readonly number: string;

  /** State whether the change ended without a merge. */
  readonly closed: boolean;

  /** State whether the author marks the change as unfinished. */
  readonly draft: boolean;

  /** Say whether the change merges without a conflict. */
  readonly mergeable:
    /** The host shows this answer. */
    | boolean
    /** The host shows that it is still computing the answer. This alone refuses no merge. */
    | null;

  /** Identify the repository that contains the head. */
  readonly sourceRepositoryId:
    /** The repository has this identifier. */
    | string
    /** The repository was deleted. */
    | null;

  /** Supply the newest commit. */
  readonly head: string;

  /** Supply the tip of the target when the change was opened. It never moves. */
  readonly openedAt: string;

  /** List the reviews from the oldest to the newest. */
  readonly reviews: readonly HostReview[];

  /** State whether a discussion is not resolved. */
  readonly hasOpenDiscussion: boolean;

  /** Say how the change entered its target. */
  readonly merged:
    /** The change is merged. */
    | MergedChange
    /** The change is not merged. */
    | null;
};

/** Replace fields of the change that need no commit, review or merge. */
export type ChangeUpdate = Partial<
  Pick<
    ForgeChange,
    /** Close the change without a merge, or open it again. */
    | "closed"
    /** Mark the change as unfinished or as ready. */
    | "draft"
    /** Choose the shown answer about a conflict. */
    | "mergeable"
    /** Move the head into another repository, or delete that repository with null. */
    | "sourceRepositoryId"
  >
>;

/** Hold the rules of the target branch, which the host enforces when a merge arrives. */
export type HostRules = Omit<
  TargetRules,
  /** The host tells more about a bypass than a provider reports. */
  | "bypass"
  /** Only a provider computes the digest. */
  | "digest"
> & {
  /** State whether a new head withdraws every approval. */
  readonly dismissStale: boolean;

  /** Say whether the account can merge against the rules. */
  readonly bypass:
    /** The host holds the account to every rule. */
    | "never"
    /** The account can ignore the rules at any time. */
    | "always"
    /** The account can ignore the rules, but only for a change. */
    | "changes"
    /** The host holds the account to every rule, but does not say so. */
    | "untold";
};

/** Say in one word what keeps the change from its target. The words are those of GitHub. */
type Standing =
  /** Nothing prevents the merge. */
  | "clean"
  /** A rule prevents the merge. */
  | "blocked"
  /** The head lacks the present tip of the target. */
  | "behind"
  /** The change has a conflict. */
  | "dirty"
  /** The change is unfinished. */
  | "draft"
  /** A result that no rule requires is no success. */
  | "unstable"
  /** The host does not say anything. */
  | "unknown";

/** Compare two commits by their histories. */
type Comparison = {
  /** Count the commits that only the head contains. */
  readonly ahead: number;

  /** Count the commits that only the base contains. */
  readonly behind: number;

  /** Supply the newest commit that both contain. */
  readonly mergeBase: string;
};

/** Describe what a merge asks for, apart from the wire format. */
type MergeRequest = {
  /** Supply the only head that may be merged. */
  readonly head: string;

  /** Supply the complete message of the new commit. */
  readonly message: string;
};

/** Say why the host refuses a merge. */
type Refusal =
  /** The state of the change or a rule of the target forbids the merge. */
  | "rule"
  /** The change has another head than the request names. */
  | "head";

/** Show the rules of the target at one address. A format can spread them over several ones. */
type RulesView = {
  /** Name the route below the API root, including its query. */
  readonly route: string;

  /** Show this part of the rules. */
  readonly show: (rules: HostRules) => unknown;
};

/** Translate the state of the host into one wire format. Every route is below the API root. */
type MergeWire = {
  /** Name the route of the change. */
  readonly changeRoute: string;

  /** Name the route that merges the change. */
  readonly mergeRoute: string;

  /** Name the route of one branch. */
  readonly branchRoute: (ref: string) => string;

  /** Name the route of one commit. */
  readonly commitRoute: (revision: string) => string;

  /** Name the route that compares two commits. */
  readonly comparisonRoute: (base: string, head: string) => string;

  /** List the routes that show the rules of the target. */
  readonly rulesViews: readonly RulesView[];

  /** Show the change. A format can leave out the standing. */
  readonly showChange: (change: ForgeChange, standing: Standing) => unknown;

  /** Show a branch with its present commit. */
  readonly showBranch: (ref: string, revision: string) => unknown;

  /** Show a commit. */
  readonly showCommit: (commit: MergeCommit) => unknown;

  /** Show the comparison of two commits. */
  readonly showComparison: (comparison: Comparison) => unknown;

  /** Read the body of a merge. A body in another form throws, so that the test fails loudly. */
  readonly readMerge: (body: unknown) => MergeRequest;

  /** Show the commit that a merge created. */
  readonly showMerged: (revision: string) => unknown;
};

/**
 * Supply the status of each refusal. The numbers for GitHub come from its documentation, and no
 * request to the real host has confirmed them yet.
 */
const refusalStatuses: Readonly<Record<MergeForm, Readonly<Record<Refusal, number>>>> = {
  github: {
    rule: 405,
    head: 409,
  },
  controlled: {
    rule: 422,
    head: 412,
  },
};

/** Build an identifier in the form of a SHA-1 that differs for every text. */
function syntheticId(text: string) {
  return sha256(text).slice(0, 40);
}

/** Identify the files of a commit that shares them with no other commit. */
function ownTree(revision: string) {
  return syntheticId(`tree of ${revision}`);
}

/** Join the title and the text of a commit as Git does, with an empty line between them. */
function fullMessage(title: string, text: string) {
  return text === "" ? title : `${title}\n\n${text}`;
}

/** Detect a change that can no longer enter its target. */
function isFinished({ closed, merged }: ForgeChange) {
  return closed || merged !== null;
}

/** Encode one path segment, ignoring the position that a collection passes along. */
function encodeSegment(segment: string) {
  return encodeURIComponent(segment);
}

/** Encode each part of a name alone, so that its slashes keep separating segments. */
function encodeParts(name: string) {
  return name.split("/").map(encodeSegment).join("/");
}

/** Identify the only ruleset of GitHub's form. */
const rulesetId = 8_800_001;

/** Show where a rule comes from, as GitHub does beside every rule. */
const ruleSource = {
  ruleset_id: rulesetId,
  ruleset_source_type: "Repository",
  ruleset_source: mergeSite.path.join("/"),
};

/** List the methods that GitHub can permit. A queue is a rule of its own there. */
const githubMethods: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** Show the rule about reviews and methods as GitHub does. */
function shownReviewRule(rules: HostRules) {
  /** Match a method that the rules permit. */
  function isPermitted(method: MergeMethod) {
    return rules.methods.includes(method);
  }

  return {
    type: "pull_request",
    ...ruleSource,
    parameters: {
      required_approving_review_count: rules.approvals,
      dismiss_stale_reviews_on_push: rules.dismissStale,
      required_review_thread_resolution: rules.resolvedDiscussions,
      allowed_merge_methods: githubMethods.filter(isPermitted),
    },
  };
}

/** Show one required check as GitHub does. Without an application the key is missing. */
function shownRequiredCheck({ name, producerId }: EnforcedCheck) {
  if (producerId === null) {
    return {
      context: name,
    };
  }

  return {
    context: name,
    integration_id: Number(producerId),
  };
}

/** Show the rule about checks as GitHub does, or nothing if the host requires none of it. */
function shownCheckRules({ upToDate, checks }: HostRules) {
  const hasNoRule = !upToDate && checks.length === 0;

  if (hasNoRule) {
    return [];
  }

  return [
    {
      type: "required_status_checks",
      ...ruleSource,
      parameters: {
        strict_required_status_checks_policy: upToDate,
        required_status_checks: checks.map(shownRequiredCheck),
      },
    },
  ];
}

/** Show the rule about a queue as GitHub does, or nothing for a branch without one. */
function shownQueueRules({ queue }: HostRules) {
  if (!queue) {
    return [];
  }

  return [
    {
      type: "merge_queue",
      ...ruleSource,
      parameters: {
        merge_method: "MERGE",
      },
    },
  ];
}

/** Show the active rules of the target as GitHub does. */
function shownRules(rules: HostRules) {
  return [shownReviewRule(rules), ...shownCheckRules(rules), ...shownQueueRules(rules)];
}

/** Spell each answer about a bypass as GitHub does. */
const githubBypasses: Readonly<
  Record<
    Exclude<
      HostRules["bypass"],
      /** GitHub leaves out the key instead. */
      "untold"
    >,
    string
  >
> = {
  never: "never",
  always: "always",
  changes: "pull_requests_only",
};

/** Show whether the account can ignore the ruleset, or nothing if the host does not tell. */
function shownBypass({ bypass }: HostRules) {
  if (bypass === "untold") {
    return {};
  }

  return {
    current_user_can_bypass: githubBypasses[bypass],
  };
}

/** Show the ruleset as GitHub does. */
function shownRuleset(rules: HostRules) {
  return {
    id: rulesetId,
    name: "target",
    target: "branch",
    source_type: ruleSource.ruleset_source_type,
    source: ruleSource.ruleset_source,
    enforcement: "active",
    ...shownBypass(rules),
  };
}

/**
 * Name the commit that GitHub shows as the merge of a change without one. It only prepared this
 * commit to look for a conflict, so the commit proves no merge.
 */
function preparedMerge({ head, mergeable }: ForgeChange) {
  return mergeable === null ? null : syntheticId(`prepared merge of ${head}`);
}

/** Show the repository of the head as GitHub does. */
function shownSource({ sourceRepositoryId }: ForgeChange) {
  if (sourceRepositoryId === null) {
    return null;
  }

  return {
    id: Number(sourceRepositoryId),
  };
}

/** Show the account that merged the change as GitHub does. */
function shownMerger({ merged }: ForgeChange) {
  const merger = merged?.by ?? null;

  // A merge by a deleted account looks like no merge here, so only another field proves one.
  if (merger === null) {
    return null;
  }

  return {
    id: Number(merger),
  };
}

/** Show the change as GitHub does. The commit of the base is the one from its opening. */
function shownPull(change: ForgeChange, standing: Standing) {
  const { number, draft, mergeable, head, openedAt, merged } = change;

  const hasEnded = isFinished(change);

  return {
    number: Number(number),
    state: hasEnded ? "closed" : "open",
    draft,
    merged: merged !== null,
    mergeable: hasEnded ? null : mergeable,
    mergeable_state: standing,
    merge_commit_sha: merged === null ? preparedMerge(change) : merged.revision,
    merged_by: shownMerger(change),
    auto_merge: null,
    head: {
      ref: mergeBranches.source,
      sha: head,
      repo: shownSource(change),
    },
    base: {
      ref: mergeBranches.target,
      sha: openedAt,
      repo: {
        id: Number(mergeSite.repositoryId),
      },
    },
  };
}

/** Show a branch as GitHub does. */
function shownBranch(ref: string, revision: string) {
  return {
    ref: `refs/heads/${ref}`,
    object: {
      type: "commit",
      sha: revision,
    },
  };
}

/** Show the identifier of a commit as GitHub does inside another object. */
function shownSha(sha: string) {
  return {
    sha,
  };
}

/** Show a commit as GitHub does. */
function shownCommit({ revision, parents, tree, message }: MergeCommit) {
  return {
    sha: revision,
    tree: shownSha(tree),
    parents: parents.map(shownSha),
    message,
  };
}

/** Say in GitHub's words where the head is, as seen from the base. */
function comparisonStatus({ ahead, behind }: Comparison) {
  const hasDiverged = ahead > 0 && behind > 0;

  if (hasDiverged) {
    return "diverged";
  }

  if (ahead > 0) {
    return "ahead";
  }

  return behind > 0 ? "behind" : "identical";
}

/** Show the comparison of two commits as GitHub does. */
function shownComparison(comparison: Comparison) {
  return {
    status: comparisonStatus(comparison),
    ahead_by: comparison.ahead,
    behind_by: comparison.behind,
    merge_base_commit: shownSha(comparison.mergeBase),
  };
}

/** Decode a merge in GitHub's form. Another method than the merge commit fails too. */
const decodePullMerge = S.decodeUnknownSync(
  S.Struct({
    /** Receive the only head that may be merged. */
    sha: Revision,

    /** Receive the method. GitHub would otherwise choose one itself. */
    merge_method: S.Literal("merge"),

    /** Receive the first line of the message. */
    commit_title: S.String,

    /** Receive the rest of the message. */
    commit_message: S.String,
  }),
  {
    onExcessProperty: "error",
  },
);

/** Read a merge in GitHub's form. */
function pullMerge(body: unknown): MergeRequest {
  const { sha, commit_title: title, commit_message: text } = decodePullMerge(body);

  return {
    head: sha,
    message: fullMessage(title, text),
  };
}

/** Show an accepted merge as GitHub does. */
function shownMerge(revision: string) {
  return {
    sha: revision,
    merged: true,
    message: "Pull Request successfully merged",
  };
}

/** Speak GitHub's form. */
function githubWire(): MergeWire {
  const repository = routes.github.repository(mergeSite.path);

  const changeRoute = routes.github.change(mergeSite.path, sampleNumber);

  const target = encodeURIComponent(mergeBranches.target);

  /** Name the route of one branch, which a tag with the same name does not share. */
  function branchRoute(ref: string) {
    return `${repository}/git/ref/heads/${encodeParts(ref)}`;
  }

  /** Name the route of one commit. */
  function commitRoute(revision: string) {
    return `${repository}/git/commits/${revision}`;
  }

  /** Name the route that compares two commits. */
  function comparisonRoute(base: string, head: string) {
    return `${repository}/compare/${base}...${head}`;
  }

  return {
    changeRoute,
    mergeRoute: `${changeRoute}/merge`,
    branchRoute,
    commitRoute,
    comparisonRoute,
    rulesViews: [
      {
        route: `${repository}/rules/branches/${target}?per_page=100&page=1`,
        show: shownRules,
      },
      {
        route: `${repository}/rulesets/${rulesetId}`,
        show: shownRuleset,
      },
    ],
    showChange: shownPull,
    showBranch: shownBranch,
    showCommit: shownCommit,
    showComparison: shownComparison,
    readMerge: pullMerge,
    showMerged: shownMerge,
  };
}

/** Name a way into the target in the second form. */
type Way =
  /** Create a commit with both parents. */
  | "join"
  /** Put the change into one commit. */
  | "flatten"
  /** Repeat each commit on the target. */
  | "replay"
  /** Move the target without a commit. */
  | "advance"
  /** Wait in a queue. */
  | "train";

/** Spell each method in the second form. */
const controlledWays: Readonly<Record<MergeMethod, Way>> = {
  merge: "join",
  squash: "flatten",
  rebase: "replay",
  fastForward: "advance",
  queue: "train",
};

/** Spell one method in the second form. */
function shownWay(method: MergeMethod) {
  return controlledWays[method];
}

/** Show one required check in the second form, which writes a missing application as null. */
function shownResult({ name, producerId }: EnforcedCheck) {
  return {
    label: name,
    reporter: producerId,
  };
}

/** Show whether the account can ignore the guard, or nothing if the host does not tell. */
function shownExemption({ bypass }: HostRules) {
  if (bypass === "untold") {
    return {};
  }

  return {
    exempt: bypass !== "never",
  };
}

/** Say whether the host enforces the present tip. Like GitHub, it needs a required check for that. */
function enforcesTip({ upToDate, checks }: HostRules) {
  return upToDate && checks.length > 0;
}

/** Show every rule of the target in the second form, which needs only one answer for them. */
function shownGuard(rules: HostRules) {
  return {
    current: enforcesTip(rules),
    results: rules.checks.map(shownResult),
    consents: rules.approvals,
    fresh: rules.dismissStale,
    settled: rules.resolvedDiscussions,
    ways: rules.methods.map(shownWay),
    train: rules.queue,
    ...shownExemption(rules),
  };
}

/** Spell the state of the change in the second form. */
function shownPhase({ closed, merged }: ForgeChange) {
  if (merged !== null) {
    return "landed";
  }

  return closed ? "withdrawn" : "waiting";
}

/** Spell the answer about a conflict in the second form. */
function shownFit({ mergeable }: ForgeChange) {
  if (mergeable === null) {
    return "pending";
  }

  return mergeable ? "yes" : "no";
}

/** Show how the change entered its target in the second form. */
function shownLanding({ merged }: ForgeChange) {
  if (merged === null) {
    return null;
  }

  return {
    commit: merged.revision,
    by: merged.by,
  };
}

/** Show the change in the second form. It also answers the check of the repository's identity. */
function shownProposal(change: ForgeChange) {
  return {
    number: Number(change.number),
    from: change.sourceRepositoryId,
    to: mergeSite.repositoryId,
    branch: mergeBranches.target,
    revision: change.head,
    phase: shownPhase(change),
    unfinished: change.draft,
    fits: shownFit(change),
    landing: shownLanding(change),
  };
}

/** Show a branch in the second form, which does not repeat its name. */
function shownHead(_ref: string, revision: string) {
  return {
    commit: revision,
  };
}

/** Show a commit in the second form. */
function shownRecord({ revision, parents, tree, message }: MergeCommit) {
  return {
    id: revision,
    before: parents,
    files: tree,
    note: message,
  };
}

/** Show in the second form whether the head contains the base. */
function shownAncestry({ behind }: Comparison) {
  return {
    contained: behind === 0,
  };
}

/** Decode a merge in the second form. */
const decodeLanding = S.decodeUnknownSync(
  S.Struct({
    /** Receive the only head that may be merged. */
    at: Revision,

    /** Receive the complete message. */
    note: S.String,
  }),
  {
    onExcessProperty: "error",
  },
);

/** Read a merge in the second form. */
function controlledMerging(body: unknown): MergeRequest {
  const { at, note } = decodeLanding(body);

  return {
    head: at,
    message: note,
  };
}

/** Show an accepted merge in the second form. */
function shownLanded(revision: string) {
  return {
    landed: revision,
  };
}

/** Speak the second form, whose routes put a whole name into one segment. */
function controlledWire(): MergeWire {
  const store = routes.controlled.repository(mergeSite.path);

  const changeRoute = routes.controlled.change(mergeSite.path, sampleNumber);

  /** Name the route of one branch. */
  function branchRoute(ref: string) {
    return `${store}/heads/${encodeURIComponent(ref)}`;
  }

  /** Name the route of one commit. */
  function commitRoute(revision: string) {
    return `${store}/commits/${revision}`;
  }

  /** Name the route that says whether the head contains the base. */
  function comparisonRoute(base: string, head: string) {
    return `${store}/ancestry/${base}/${head}`;
  }

  return {
    changeRoute,
    mergeRoute: `${changeRoute}/land`,
    branchRoute,
    commitRoute,
    comparisonRoute,
    rulesViews: [
      {
        route: `${store}/guards/${encodeURIComponent(mergeBranches.target)}`,
        show: shownGuard,
      },
    ],
    showChange: shownProposal,
    showBranch: shownHead,
    showCommit: shownRecord,
    showComparison: shownAncestry,
    readMerge: controlledMerging,
    showMerged: shownLanded,
  };
}

/** Receive the rules of a branch in the second form. */
const Guard = S.Struct({
  /** Receive whether the head must contain the present tip. */
  current: S.Boolean,

  /** Receive every required check. */
  results: S.Array(
    S.Struct({
      /** Receive the exact name of the check. */
      label: S.String,

      /** Receive the application, or null if any one may report the check. */
      reporter: S.NullOr(S.String),
    }),
  ),

  /** Receive the number of required approvals. */
  consents: S.Int,

  /** Receive whether a new head withdraws every approval. */
  fresh: S.Boolean,

  /** Receive whether every discussion must be resolved. */
  settled: S.Boolean,

  /** Receive the permitted ways. A word that this provider does not know fails the read. */
  ways: S.Array(S.Literals(["join", "flatten", "replay", "advance", "train"])),

  /** Receive whether every merge goes through a queue. */
  train: S.Boolean,

  /** Receive whether the account can ignore the guard. The host can leave it out. */
  exempt: S.optionalKey(S.Boolean),
});

/** Receive the decoded rules of a branch in the second form. */
type Guard = typeof Guard.Type;

const decodeGuard = S.decodeUnknownEffect(Guard);

/** Receive a change in the second form. */
const Proposal = S.Struct({
  /** Receive the number within the repository. */
  number: S.Int,

  /** Receive the repository of the head, or null if it was deleted. */
  from: S.NullOr(S.String),

  /** Receive the branch that would receive the change. */
  branch: S.String,

  /** Receive the newest commit. */
  revision: Revision,

  /** Receive the state. */
  phase: S.Literals(["waiting", "withdrawn", "landed"]),

  /** Receive whether the author still works on the change. */
  unfinished: S.Boolean,

  /** Receive whether the change has no conflict. */
  fits: S.Literals(["yes", "no", "pending"]),

  /** Receive how the change entered its target, or null if it did not. */
  landing: S.NullOr(
    S.Struct({
      /** Receive the commit that the merge created. */
      commit: Revision,

      /** Receive the account, or null if it was deleted. */
      by: S.NullOr(S.String),
    }),
  ),
});

/** Receive a decoded change in the second form. */
type Proposal = typeof Proposal.Type;

const decodeProposal = S.decodeUnknownEffect(Proposal);

/** Decode a branch in the second form. */
const decodeHead = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the present commit. */
    commit: Revision,
  }),
);

/** Decode a commit in the second form. */
const decodeRecord = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the identifier of the commit. */
    id: Revision,

    /** Receive the parents in their order. */
    before: S.Array(Revision),

    /** Receive the identifier of the files. */
    files: Revision,

    /** Receive the complete message. */
    note: S.String,
  }),
);

/** Decode the relation of two commits in the second form. */
const decodeAncestry = S.decodeUnknownEffect(
  S.Struct({
    /** Receive whether the head contains the tip. */
    contained: S.Boolean,
  }),
);

/** Decode the answer to a merge in the second form. */
const decodeLanded = S.decodeUnknownOption(
  S.Struct({
    /** Receive the commit that the merge created. */
    landed: Revision,
  }),
);

/** Translate each way of the second form. It stays apart from the words that the host uses. */
const methodsByWay: Readonly<Record<Way, MergeMethod>> = {
  join: "merge",
  flatten: "squash",
  replay: "rebase",
  advance: "fastForward",
  train: "queue",
};

/** Translate one way of the second form. */
function toMethod(way: Way) {
  return methodsByWay[way];
}

/** Translate one required check of the second form. */
function toEnforcedCheck({ label, reporter }: Guard["results"][number]): EnforcedCheck {
  return {
    name: label,
    producerId: reporter,
  };
}

/** Write a check as text, so that two checks have an order. */
function checkText({ name, producerId }: EnforcedCheck) {
  return JSON.stringify([name, producerId]);
}

/** Order two checks by the code units of their text, because a locale could change the digest. */
function compareChecks(left: EnforcedCheck, right: EnforcedCheck) {
  return checkText(left) < checkText(right) ? -1 : 1;
}

/** Translate what the second form says about a bypass. */
function toBypass({ exempt }: Guard): TargetRules["bypass"] {
  if (exempt === undefined) {
    return "unknown";
  }

  return exempt ? "possible" : "never";
}

/** Translate the rules of the second form. The order of its lists does not change the digest. */
function toRules(guard: Guard): TargetRules {
  const rules = {
    upToDate: guard.current,
    checks: guard.results.map(toEnforcedCheck).toSorted(compareChecks),
    approvals: guard.consents,
    resolvedDiscussions: guard.settled,
    methods: guard.ways.map(toMethod).toSorted(),
    queue: guard.train,
    bypass: toBypass(guard),
  };

  return {
    ...rules,
    // The shared rules have no field for the withdrawal of approvals, but a change must be noticed.
    digest: jsonDigest({
      ...rules,
      dismissStale: guard.fresh,
    }),
  };
}

/** Translate each state of the second form. */
const statesByPhase: Readonly<Record<Proposal["phase"], MergeState["state"]>> = {
  waiting: "open",
  withdrawn: "closed",
  landed: "merged",
};

/** Translate each answer about a conflict. */
const mergeableByFit: Readonly<Record<Proposal["fits"], MergeState["mergeable"]>> = {
  yes: true,
  no: false,
  pending: null,
};

/** Translate how a change of the second form entered its target. */
function toMerged({ landing }: Proposal): MergeState["merged"] {
  if (landing === null) {
    return null;
  }

  return {
    revision: landing.commit,
    by: landing.by,
  };
}

/** Translate a change of the second form together with the present tip of its target. */
function toState(proposal: Proposal, targetTip: string): MergeState {
  return {
    state: statesByPhase[proposal.phase],
    draft: proposal.unfinished,
    mergeable: mergeableByFit[proposal.fits],
    head: proposal.revision,
    sourceRepositoryId: proposal.from,
    targetBranch: proposal.branch,
    targetTip,
    merged: toMerged(proposal),
  };
}

/** Address a repository in the second form. */
function storeSegments(path: readonly string[]) {
  return ["stores", ...path];
}

/** Build a merge in the second form. */
function landingRequest(
  path: readonly string[],
  { change, head, title, message }: MergeTerms,
): WriteRequest {
  return {
    method: "PUT",
    segments: [...storeSegments(path), "proposals", change, "land"],
    body: {
      at: head,
      note: fullMessage(title, message),
    },
  };
}

/** Read the commit of an accepted merge, or return nothing for another form. */
function landedCommit(body: unknown) {
  const landed = decodeLanded(body);

  return Option.isSome(landed) ? landed.value.landed : undefined;
}

/** Detect the refusal with which a host reports an absent commit. */
function isRefused(failure: ReadRefusal) {
  return failure._tag === "RepositoryFailure" && failure.reason === "Refused";
}

/** Report an absent commit. */
function absentCommit() {
  return Effect.succeed(null);
}

/**
 * Implement the provider contract for the second form. It is a double: it proves that the contract
 * does not depend on GitHub, and it certifies no other host.
 * @param instance Installation that every failure names.
 * @returns A provider that depends on no real wire format.
 */
export function controlledMerge(instance: RepositoryInstance): MergeProvider {
  /** Report an answer that shows something else than the request named. */
  function invalidReport() {
    return repositoryFailure(instance, "InvalidReport");
  }

  /** Read every rule of a branch. */
  const rules = Effect.fn(function* (api: RepositoryApi, path: readonly string[], branch: string) {
    const segments = [...storeSegments(path), "guards", branch];

    const guard = yield* readReport(api, instance, segments, decodeGuard);

    return toRules(guard);
  });

  /** Read a change and then its target. An answer that shows another change is refused. */
  const state = Effect.fn(function* (api: RepositoryApi, path: readonly string[], change: string) {
    const store = storeSegments(path);

    const changeSegments = [...store, "proposals", change];

    const proposal = yield* readReport(api, instance, changeSegments, decodeProposal);

    if (String(proposal.number) !== change) {
      return yield* invalidReport();
    }

    const branchSegments = [...store, "heads", proposal.branch];

    const { commit: targetTip } = yield* readReport(api, instance, branchSegments, decodeHead);

    return toState(proposal, targetTip);
  });

  /** Read whether the head contains the tip. */
  const contains = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    head: string,
    tip: string,
  ) {
    const segments = [...storeSegments(path), "ancestry", tip, head];

    const { contained } = yield* readReport(api, instance, segments, decodeAncestry);

    return contained;
  });

  /** Read a commit that exists and refuse an answer that shows another one. */
  const readCommit = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    sha: string,
  ) {
    const segments = [...storeSegments(path), "commits", sha];

    const { id, before, files, note } = yield* readReport(api, instance, segments, decodeRecord);

    if (id !== sha) {
      return yield* invalidReport();
    }

    const shown: MergeCommit = {
      revision: id,
      parents: before,
      tree: files,
      message: note,
    };

    return shown;
  });

  /** Read a commit, or null if the repository does not contain it. */
  function commit(api: RepositoryApi, path: readonly string[], sha: string) {
    return readCommit(api, path, sha).pipe(Effect.catchIf(isRefused, absentCommit));
  }

  return {
    provider: "controlled",
    rules,
    state,
    contains,
    merge: landingRequest,
    merged: landedCommit,
    commit,
  };
}

/** Hold the rules before a test changes one. They enforce the whole decision of `adoption`. */
const seedRules: HostRules = {
  upToDate: true,
  checks: [mergeCheck],
  approvals: 1,
  dismissStale: true,
  resolvedDiscussions: true,
  methods: ["merge"],
  queue: false,
  bypass: "never",
};

/** Hold the change before a test touches it. It meets every rule. */
const seedChange: ForgeChange = {
  number: mergeChange,
  closed: false,
  draft: false,
  mergeable: true,
  sourceRepositoryId: mergeSite.repositoryId,
  head: mergeRevisions.head,
  openedAt: mergeRevisions.target,
  reviews: [
    {
      accountId: String(accounts.reviewer.id),
      decision: "approved",
    },
  ],
  hasOpenDiscussion: false,
  merged: null,
};

/** Keep the newest decision of each account. */
function standingDecisions(reviews: readonly HostReview[]) {
  const standing = new Map<string, HostReview["decision"]>();

  for (const { accountId, decision } of reviews) {
    standing.set(accountId, decision);
  }

  return [...standing.values()];
}

/** Match a decision in favor of the change. */
function isApproval(decision: HostReview["decision"]) {
  return decision === "approved";
}

/** Detect too few approvals or an open request for changes, unless the rules ask for no review. */
function lacksApproval({ reviews }: ForgeChange, { approvals }: HostRules) {
  if (approvals === 0) {
    return false;
  }

  const decisions = standingDecisions(reviews);

  return decisions.includes("changesRequested") || decisions.filter(isApproval).length < approvals;
}

/** Withdraw an approval, because it belongs to an earlier head. */
function withdrawApproval(review: HostReview): HostReview {
  if (review.decision !== "approved") {
    return review;
  }

  return {
    ...review,
    decision: "dismissed",
  };
}

/** Detect a check whose newest result is a success. */
function hasPassed(reports: readonly CheckReport[], { name, producerId }: EnforcedCheck) {
  /** Match the name and the application, unless any application may report the check. */
  function isResult(report: CheckReport) {
    return report.name === name && (producerId === null || report.producerId === producerId);
  }

  return reports.findLast(isResult)?.conclusion === "success";
}

/** Detect a listed check without a success. */
function lacksSuccess(reports: readonly CheckReport[], checks: readonly EnforcedCheck[]) {
  /** Match a check that is absent, unfinished or failed. */
  function isUnsuccessful(check: EnforcedCheck) {
    return !hasPassed(reports, check);
  }

  return checks.some(isUnsuccessful);
}

/** Detect rules that forbid a merge commit for every change. */
function forbidsMerge({ methods, queue }: HostRules) {
  return queue || !methods.includes("merge");
}

/** Detect an open discussion under rules that require a resolved one. */
function lacksResolution({ hasOpenDiscussion }: ForgeChange, rules: HostRules) {
  return rules.resolvedDiscussions && hasOpenDiscussion;
}

/** Detect a rule against the change. A missing tip of the target is judged apart from it. */
function isBlocked(change: ForgeChange, reports: readonly CheckReport[], rules: HostRules) {
  return (
    forbidsMerge(rules) ||
    lacksApproval(change, rules) ||
    lacksSuccess(reports, rules.checks) ||
    lacksResolution(change, rules)
  );
}

/** Detect an account that the host does not hold to the rules. */
function canBypass({ bypass }: HostRules) {
  return bypass === "always" || bypass === "changes";
}

/** Keep the commits of the host with the history of each one. */
function commitGraph() {
  const stored = new Map<string, MergeCommit>();

  const histories = new Map<string, ReadonlySet<string>>();

  /** Read a commit. A test that names an unknown one is wrong. */
  function read(revision: string) {
    const commit = stored.get(revision);

    if (!commit) {
      throw Error("The host has no such commit");
    }

    return commit;
  }

  /** List a commit together with everything before it. */
  function historyOf(revision: string) {
    const history = histories.get(revision);

    if (!history) {
      throw Error("The host has no such commit");
    }

    return history;
  }

  /** Add a commit whose parents are already known. */
  function add(commit: MergeCommit) {
    const history = new Set([commit.revision]);

    for (const parent of commit.parents) {
      for (const ancestor of historyOf(parent)) {
        history.add(ancestor);
      }
    }

    stored.set(commit.revision, commit);

    histories.set(commit.revision, history);
  }

  /** Detect a head that is the tip itself or comes after it. */
  function contains(head: string, tip: string) {
    return historyOf(head).has(tip);
  }

  /** Count the commits that the first history has and the second one lacks. */
  function countMissing(revision: string, other: string) {
    let count = 0;

    for (const ancestor of historyOf(revision)) {
      if (!contains(other, ancestor)) {
        count += 1;
      }
    }

    return count;
  }

  /** Find the shared commit with the longest history, because no other shared one contains it. */
  function mergeBase(base: string, head: string) {
    let nearest = "";

    let depth = 0;

    for (const ancestor of historyOf(head)) {
      const { size } = historyOf(ancestor);

      const isNearer = contains(base, ancestor) && size > depth;

      if (isNearer) {
        nearest = ancestor;

        depth = size;
      }
    }

    if (depth === 0) {
      throw Error("The commits share no history");
    }

    return nearest;
  }

  /** Compare two commits, as seen from the base. */
  function compare(base: string, head: string): Comparison {
    return {
      ahead: countMissing(head, base),
      behind: countMissing(base, head),
      mergeBase: mergeBase(base, head),
    };
  }

  /** List every commit in the order of its creation. */
  function revisions(): readonly string[] {
    return [...stored.keys()];
  }

  return {
    read,
    add,
    contains,
    compare,
    revisions,
  };
}

/** Answer with a problem, whose text Tessera does not read. */
function problem(status: number, message: string): Answer {
  return {
    status,
    headers: {},
    body: {
      message,
    },
  };
}

/** Answer with an outage, which proves nothing about the request before it. */
function outage() {
  return problem(502, "Bad Gateway");
}

/** Do nothing before a merge. */
function keepState() {}

/** Recognize a request that can change something. */
function isWrite({ method }: ReceivedRequest) {
  return method !== "GET";
}

/**
 * Keep one change, its target and the rules behind one controlled server and answer from their
 * present state. The host judges a merge by its own rules, whatever the caller read before.
 * @param server Server that answers the requests.
 * @param wire Wire format of the requests and the answers.
 * @param statuses Status of each refusal in that format.
 * @returns Functions that change and read the state.
 */
function mergeForge(
  server: LoopbackServer,
  wire: MergeWire,
  statuses: Readonly<Record<Refusal, number>>,
) {
  const graph = commitGraph();

  const branches = new Map<string, string>();

  // The key is a commit, so that a new head starts without any result.
  const reports = new Map<string, readonly CheckReport[]>();

  let change = seedChange;

  let rules = seedRules;

  let mode: WriteMode = "answer";

  let beforeMerge: () => void = keepState;

  /** Refuse another number than that of the change, because a test that names it is wrong. */
  function requireChange(number: string) {
    if (number !== change.number) {
      throw Error("The host has no such change");
    }
  }

  /** Replace fields of the change. */
  function setChange(changes: Partial<ForgeChange>) {
    change = {
      ...change,
      ...changes,
    };
  }

  /** Read the present commit of a branch. A test that names an unknown branch is wrong. */
  function tip(branch: string) {
    const revision = branches.get(branch);

    if (revision === undefined) {
      throw Error("The host has no such branch");
    }

    return revision;
  }

  /** Put a branch at a commit and serve it there. */
  function moveBranch(ref: string, revision: string) {
    branches.set(ref, revision);

    server.answer(wire.branchRoute(ref), success(wire.showBranch(ref, revision)));
  }

  /** Serve the comparison of two commits, which never changes. */
  function serveComparison(base: string, head: string) {
    const comparison = graph.compare(base, head);

    server.answer(wire.comparisonRoute(base, head), success(wire.showComparison(comparison)));
  }

  /** Add a commit and serve it together with its relation to every other commit. */
  function addCommit(commit: MergeCommit) {
    graph.add(commit);

    server.answer(wire.commitRoute(commit.revision), success(wire.showCommit(commit)));

    for (const known of graph.revisions()) {
      serveComparison(known, commit.revision);

      serveComparison(commit.revision, known);
    }
  }

  /** Name the next commit. */
  function nextRevision() {
    return syntheticId(`commit ${graph.revisions().length}`);
  }

  /** Add an ordinary commit with files of its own and return its identifier. */
  function appendCommit(parent: string, message: string) {
    const revision = nextRevision();

    addCommit({
      revision,
      parents: [parent],
      tree: ownTree(revision),
      message,
    });

    return revision;
  }

  /** List the results of a commit from the oldest to the newest. */
  function reportsOf(revision: string) {
    return reports.get(revision) ?? [];
  }

  /** Detect a head without the present tip of the target. */
  function isBehind() {
    return !graph.contains(change.head, tip(mergeBranches.target));
  }

  /** Detect a missing tip of the target that the rules do not permit. */
  function lacksTip() {
    return enforcesTip(rules) && isBehind();
  }

  /** Say what the rules have against the present head. */
  function ruleStanding(): Standing {
    const results = reportsOf(change.head);

    if (isBlocked(change, results, rules)) {
      return "blocked";
    }

    if (lacksTip()) {
      return "behind";
    }

    // Every reported check is compared with the results here, also one that no rule requires.
    return lacksSuccess(results, results) ? "unstable" : "clean";
  }

  /** Say in one word what the host has against the change. */
  function standing(): Standing {
    const isUndecided = isFinished(change) || change.mergeable === null;

    if (isUndecided) {
      return "unknown";
    }

    if (change.draft) {
      return "draft";
    }

    return change.mergeable ? ruleStanding() : "dirty";
  }

  /** Detect a rule that the merge would break. */
  function breaksRules() {
    const results = reportsOf(change.head);

    return isBlocked(change, results, rules) || lacksTip();
  }

  /** Find what the host has against a merge of this head, or nothing for a permitted merge. */
  function refusalOf(head: string):
    /** The host refuses the merge for this reason. */
    | Refusal
    /** The host permits the merge. */
    | undefined {
    const cannotEnter = isFinished(change) || change.draft;

    if (cannotEnter) {
      return "rule";
    }

    if (head !== change.head) {
      return "head";
    }

    if (change.mergeable === false) {
      return "rule";
    }

    // A bypass covers the rules alone, so the state and the head were judged before it.
    const isHeldBack = !canBypass(rules) && breaksRules();

    return isHeldBack ? "rule" : undefined;
  }

  /** Create the merge onto the present tip of the target and return its commit. */
  function land(message: string, by: MergedChange["by"]) {
    const { head } = change;

    const revision = nextRevision();

    // A head without the tip is joined with files that nobody has checked together.
    const tree = isBehind() ? ownTree(revision) : graph.read(head).tree;

    addCommit({
      revision,
      parents: [tip(mergeBranches.target), head],
      tree,
      message,
    });

    moveBranch(mergeBranches.target, revision);

    setChange({
      merged: {
        revision,
        by,
      },
    });

    return revision;
  }

  /** Answer a merge that was carried out, as the mode says. */
  function answerCarriedOut(revision: string): Answer {
    if (mode === "lose") {
      return outage();
    }

    return success(mode === "garble" ? {} : wire.showMerged(revision));
  }

  /** Refuse a merge without an effect. */
  function refuse(refusal: Refusal) {
    return problem(statuses[refusal], "Merge refused");
  }

  /** Merge the present head for the account of the token, or refuse without an effect. */
  function carryOut({ head, message }: MergeRequest) {
    const refusal = refusalOf(head);

    if (refusal !== undefined) {
      return refuse(refusal);
    }

    return answerCarriedOut(land(message, server.principalId));
  }

  /** Receive a merge and carry it out, unless the mode forbids it. */
  function receiveMerge({ body }: ReceivedRequest): Answer {
    const requested: unknown = JSON.parse(body);

    const request = wire.readMerge(requested);

    // The step can change anything, as another client could between the last read and the merge.
    beforeMerge();

    if (mode === "reject") {
      return refuse("rule");
    }

    return mode === "drop" ? outage() : carryOut(request);
  }

  /** Read the change when the request arrives. */
  function readChange() {
    return success(wire.showChange(change, standing()));
  }

  /** Serve one part of the rules. */
  function serveRules({ route, show }: RulesView) {
    /** Read the rules when the request arrives. */
    function readRules() {
      return success(show(rules));
    }

    server.answerWith(route, readRules);
  }

  /** Add a commit to a branch and return it. For the head of the change use `push` instead. */
  function advance(branch: string) {
    const revision = appendCommit(tip(branch), `Continue ${branch}`);

    moveBranch(branch, revision);

    return revision;
  }

  /** Give the change a new head without any result and return it. The rules can end approvals. */
  function push(number: string) {
    requireChange(number);

    const head = appendCommit(change.head, "Continue the change");

    setChange({
      head,
      reviews: rules.dismissStale ? change.reviews.map(withdrawApproval) : change.reviews,
    });

    moveBranch(mergeBranches.source, head);

    return head;
  }

  /** Replace fields of the change that need no commit, review or merge. */
  function update(number: string, changes: ChangeUpdate) {
    requireChange(number);

    setChange(changes);
  }

  /** Add a review of the present head. */
  function review(number: string, next: HostReview) {
    requireChange(number);

    setChange({
      reviews: [...change.reviews, next],
    });
  }

  /** Resolve every discussion of the change, or leave one open. */
  function discuss(number: string, resolved: boolean) {
    requireChange(number);

    setChange({
      hasOpenDiscussion: !resolved,
    });
  }

  /** Add the result of a check to a commit. It replaces an earlier one of the same application. */
  function report(revision: string, check: CheckReport) {
    reports.set(revision, [...reportsOf(revision), check]);
  }

  /** Replace rules of the target branch. */
  function rule(changes: Partial<HostRules>) {
    rules = {
      ...rules,
      ...changes,
    };
  }

  /** Merge the change for an account outside Tessera, whatever the rules say. */
  function mergeByHand(number: string, account: MergedChange["by"]) {
    requireChange(number);

    if (change.merged !== null) {
      throw Error("The change is already merged");
    }

    return land("Merge the change by hand", account);
  }

  /** Choose what happens to every later merge. */
  function control(next: WriteMode) {
    mode = next;
  }

  /** Run a step when a merge arrives and before the host judges it. */
  function onMerge(step: () => void) {
    beforeMerge = step;
  }

  /** List the writes that arrived, whether or not they were carried out. */
  function merges() {
    return server.requests().filter(isWrite);
  }

  /** Create the two branches. The head follows directly on the target. */
  function seedCommits() {
    addCommit({
      revision: mergeRevisions.target,
      parents: [],
      tree: ownTree(mergeRevisions.target),
      message: "Start the project",
    });

    addCommit({
      revision: mergeRevisions.head,
      parents: [mergeRevisions.target],
      tree: ownTree(mergeRevisions.head),
      message: "Start the change",
    });

    moveBranch(mergeBranches.target, mergeRevisions.target);

    moveBranch(mergeBranches.source, mergeRevisions.head);
  }

  seedCommits();

  report(mergeRevisions.head, {
    ...mergeCheck,
    conclusion: "success",
  });

  server.answerWith(wire.changeRoute, readChange);

  server.answerWrite("PUT", wire.mergeRoute, receiveMerge);

  for (const view of wire.rulesViews) {
    serveRules(view);
  }

  return {
    advance,
    push,
    update,
    review,
    discuss,
    report,
    rule,
    mergeByHand,
    control,
    onMerge,
    merges,
    tip,
  };
}

/** Control the change, its target and the rules of one controlled host. */
export type MergeForge = ReturnType<typeof mergeForge>;

/** Receive the servers behind a controlled host. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

/** Read the installation that contains the change. */
function firstInstance({ directory }: RepositoryHost): RepositoryInstance {
  const instance = directory.instances.get(firstSite.instance);

  if (!instance) {
    throw Error("The directory has no first installation");
  }

  return instance;
}

/**
 * Build a host whose first installation holds one change that is ready for its merge.
 * The second installation stays as the fixture of the repository host supplies it. No format serves
 * the lists of reviews, comments, checks and runs that an inspection reads.
 * @param servers Controlled servers of one test.
 * @param form Wire format of the first installation.
 * @returns The configured host, its state, its provider and a decision that enables the merge.
 */
export function mergeHost(servers: Servers, form: MergeForm) {
  const { first: server } = servers;

  const isGithub = form === "github";

  const host = servers.host({
    first: form,
    second: "gitlab",
  });

  const instance = firstInstance(host);

  const wire = isGithub ? githubWire() : controlledWire();

  /** Decide for merges into `main`, with some fields replaced. */
  function adoption(projectId: string, changes: Partial<MergeAdoption> = {}): MergeAdoption {
    return {
      projectId,
      adapter: instance.id,
      apiRoot: instance.apiRoot,
      repositoryId: mergeSite.repositoryId,
      principalId: server.principalId,
      method: "merge",
      targetBranch: mergeBranches.target,
      checks: {
        candidate: {
          kind: "head",
        },
        checks: [
          {
            kind: "check",
            appId: mergeCheck.producerId,
            name: mergeCheck.name,
          },
        ],
      },
      approvals: 1,
      resolvedDiscussions: true,
      ...changes,
    };
  }

  return {
    host,
    instance,
    forge: mergeForge(server, wire, refusalStatuses[form]),
    provider: isGithub ? githubMerge(instance) : controlledMerge(instance),
    adoption,
  };
}

/** Receive one configured host with its change. */
export type MergeHost = ReturnType<typeof mergeHost>;
