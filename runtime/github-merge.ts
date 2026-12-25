import { Effect, Option, Predicate, Result, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { jsonDigest } from "../digest.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type { EnforcedCheck, MergeMethod, TargetRules } from "../policies/change-merge.ts";
import type { MergeCommit, MergeProvider, MergeState, MergeTerms } from "./change-merge.ts";
import {
  HostId,
  readReport,
  repositoryFailure,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryFailure,
  type WriteRequest,
} from "./repository-host.ts";
import { readEntries, requireDecoded } from "./review-request.ts";

/** Receive a repository or an account, of which only the identifier is used. */
const Identified = S.Struct({
  /** Receive the identifier, which survives a rename. */
  id: HostId,
});

/** Receive a commit or its files, of which only the identifier is used. */
const Named = S.Struct({
  /** Receive the complete object ID. */
  sha: Revision,
});

/** Receive one active rule of a branch. Its parameters have another form for every type. */
const BranchRule = S.Struct({
  /** Receive the type. GitHub can add types that this provider does not know. */
  type: S.String,

  /** Receive the ruleset that contains the rule. */
  ruleset_id: HostId,

  /** Receive the parameters. A rule without any omits them. */
  parameters: S.optionalKey(S.Unknown),
});

/** Receive one decoded rule of a branch. */
type BranchRule = typeof BranchRule.Type;

const decodeBranchRules = S.decodeUnknownEffect(S.Array(BranchRule));

/** Receive the parameters of a rule about reviews and methods. */
const ReviewRule = S.Struct({
  /** Receive the number of required approvals. */
  required_approving_review_count: S.Int,

  /** Receive whether every discussion must be resolved. */
  required_review_thread_resolution: S.Boolean,

  /** Receive the permitted methods. GitHub documents the list as optional. */
  allowed_merge_methods: S.optionalKey(S.Array(S.String)),
});

/** Receive the decoded parameters of a rule about reviews and methods. */
type ReviewRule = typeof ReviewRule.Type;

const decodeReviewRules = S.decodeUnknownEffect(S.Array(ReviewRule));

/** Receive the parameters of a rule about checks. */
const CheckRule = S.Struct({
  /** Receive whether the head must contain the present tip of the target. */
  strict_required_status_checks_policy: S.Boolean,

  /** Receive every required check. */
  required_status_checks: S.Array(
    S.Struct({
      /** Receive the exact name of the check. */
      context: S.String,

      /** Receive the application. Without the key any application may report the check. */
      integration_id: S.optionalKey(HostId),
    }),
  ),
});

/** Receive the decoded parameters of a rule about checks. */
type CheckRule = typeof CheckRule.Type;

const decodeCheckRules = S.decodeUnknownEffect(S.Array(CheckRule));

/** Receive a ruleset, of which only the bypass is used. The branch already lists its rules. */
const Ruleset = S.Struct({
  /** Receive the identifier. */
  id: HostId,

  /** Receive whether the account can ignore the ruleset. GitHub can leave it out. */
  current_user_can_bypass: S.optionalKey(S.String),
});

/** Receive one decoded ruleset. */
type Ruleset = typeof Ruleset.Type;

const decodeRuleset = S.decodeUnknownEffect(Ruleset);

/**
 * Receive a pull request. The commit of its base is left out, because it can be older than the
 * present tip of the target.
 */
const PullRequest = S.Struct({
  /** Receive the number within the repository. */
  number: HostId,

  /** Receive the state, which does not tell a merged pull request from a closed one. */
  state: S.Literals([
    /** The pull request can still be merged. */
    "open",
    /** The pull request was merged or closed without a merge. */
    "closed",
  ]),

  /** Receive whether the pull request is a draft. */
  draft: S.Boolean,

  /** Receive whether the pull request is merged. Only this field proves it. */
  merged: S.Boolean,

  /** Receive whether there is no conflict, or null while GitHub has no answer. */
  mergeable: S.NullOr(S.Boolean),

  /** Receive the commit of the merge. Before the merge it is only a prepared one. */
  merge_commit_sha: S.NullOr(Revision),

  /** Receive the account that merged the pull request, or null if GitHub names none. */
  merged_by: S.NullOr(Identified),

  /** Receive the side with the proposed commits. */
  head: S.Struct({
    /** Receive the newest commit. */
    sha: Revision,

    /** Receive the source repository, or null for a deleted one. */
    repo: S.NullOr(Identified),
  }),

  /** Receive the side that would accept the commits. */
  base: S.Struct({
    /** Receive the short name of the target branch. */
    ref: S.String,
  }),
});

/** Receive one decoded pull request. */
type PullRequest = typeof PullRequest.Type;

const decodePull = S.decodeUnknownEffect(PullRequest);

/** Decode a branch with its present commit. */
const decodeBranch = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the full name, which tells a branch from a tag. */
    ref: S.String,

    /** Receive the object that the name points at. */
    object: S.Struct({
      /** Receive the type. A branch always points at a commit. */
      type: S.Literal("commit"),

      /** Receive the complete commit ID. */
      sha: Revision,
    }),
  }),
);

/** Decode the relation of two commits, as seen from the first one. */
const decodeComparison = S.decodeUnknownEffect(
  S.Struct({
    /** Receive where the second commit is. Another word is refused, because it proves nothing. */
    status: S.Literals([
      /** The second commit contains the first one and more. */
      "ahead",
      /** Both are the same commit. */
      "identical",
      /** The first commit contains the second one and more. */
      "behind",
      /** Each commit has a history that the other one lacks. */
      "diverged",
    ]),
  }),
);

/** Receive a commit with everything that proves how it was created. */
const Commit = S.Struct({
  /** Receive the complete commit ID. */
  sha: Revision,

  /** Receive the files of the commit. */
  tree: Named,

  /** Receive the parents in their order. */
  parents: S.Array(Named),

  /** Receive the complete message. */
  message: S.String,
});

/** Receive one decoded commit. */
type Commit = typeof Commit.Type;

const decodeCommit = S.decodeUnknownEffect(Commit);

/** Decode the answer to a merge. An entry into a queue has no such form, so it proves no merge. */
const decodeMerged = S.decodeUnknownOption(
  S.Struct({
    /** Receive the word of GitHub that the merge happened. */
    merged: S.Literal(true),

    /** Receive the commit that the merge created. */
    sha: Revision,
  }),
);

/** Say whether the account can merge against the rules. */
type Bypass = TargetRules["bypass"];

/** Hold the active rules of a branch after the parameters of every known type were decoded. */
type BranchRules = {
  /** List every rule as GitHub sent it, including the types that this provider does not know. */
  readonly all: readonly BranchRule[];

  /** List the parameters of every rule about reviews and methods. */
  readonly reviews: readonly ReviewRule[];

  /** List the parameters of every rule about checks. */
  readonly checks: readonly CheckRule[];
};

/** Name the types of the rules that change a field. Any other type changes only the digest. */
const ruleTypes = {
  review: "pull_request",
  check: "required_status_checks",
  queue: "merge_queue",
} as const;

/** List the methods that GitHub can permit. A queue is a rule of its own there. */
const githubMethods: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** Name the parameters whose lists are sets, so that another order is no other rule. */
const setParameters: ReadonlySet<string> = new Set([
  "required_status_checks",
  "allowed_merge_methods",
]);

/** Begin the full name of every branch. The name of a tag begins in another way. */
const branchPrefix = "refs/heads/";

/** Address a repository. */
function repositorySegments(path: readonly string[]) {
  return ["repos", ...path];
}

/** Address a pull request. */
function pullSegments(path: readonly string[], change: string) {
  return [...repositorySegments(path), "pulls", change];
}

/** Address a branch. Each part of its name is a segment, because a segment hides its slashes. */
function branchSegments(path: readonly string[], ref: string) {
  return [...repositorySegments(path), "git", "ref", "heads", ...ref.split("/")];
}

/** Order two texts by their code units, because a locale could change the digest. */
function compareTexts(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/** Order two fields of an object by their keys. */
function compareFields([left]: [string, unknown], [right]: [string, unknown]) {
  return compareTexts(left, right);
}

/** Give an object sorted keys while it is written as JSON. Any other value stays. */
function withSortedKeys(_key: string, value: unknown) {
  if (!Predicate.isObject(value)) {
    return value;
  }

  return Object.fromEntries(Object.entries(value).toSorted(compareFields));
}

/** Write a value as JSON in which the order of the keys at the host has no effect. */
function canonicalText(value: unknown) {
  return JSON.stringify(value, withSortedKeys);
}

/** Sort the lists that are sets too. Every other list keeps its order, which can have a meaning. */
function withSortedSets(key: string, value: unknown) {
  const isSet = setParameters.has(key) && Array.isArray(value);

  return isSet ? value.map(canonicalText).toSorted() : withSortedKeys(key, value);
}

/** Write a rule with all its parameters. It enforces the same in any ruleset, so none is named. */
function ruleText({ type, parameters }: BranchRule) {
  return JSON.stringify([type, parameters], withSortedSets);
}

/** Write every different rule once in a fixed order. */
function ruleTexts(rules: readonly BranchRule[]) {
  return [...new Set(rules.map(ruleText))].toSorted();
}

/** Select the parameters of every rule of one type. */
function parametersOf(rules: readonly BranchRule[], wanted: string) {
  /** Match the type exactly. */
  function isWanted({ type }: BranchRule) {
    return type === wanted;
  }

  /** Keep the parameters alone. Missing ones fail later, because a known type needs them. */
  function toParameters({ parameters }: BranchRule) {
    return parameters;
  }

  return rules.filter(isWanted).map(toParameters);
}

/** Detect the rule that sends every merge through a queue. */
function isQueue({ type }: BranchRule) {
  return type === ruleTypes.queue;
}

/** Detect a rule that refuses a head without the present tip. Without a check GitHub ignores it. */
function isStrict({
  strict_required_status_checks_policy: strict,
  required_status_checks: checks,
}: CheckRule) {
  return strict && checks.length > 0;
}

/** Select the number of approvals that one rule requires. */
function approvalsOf({ required_approving_review_count: approvals }: ReviewRule) {
  return approvals;
}

/** Detect a rule that refuses an open discussion. */
function requiresResolution({ required_review_thread_resolution: required }: ReviewRule) {
  return required;
}

/** Select the checks that one rule requires. */
function requiredChecksOf({ required_status_checks: checks }: CheckRule) {
  return checks;
}

/** Translate one required check. */
function toEnforcedCheck({
  context,
  integration_id: application,
}: CheckRule["required_status_checks"][number]): EnforcedCheck {
  return {
    name: context,
    producerId: application === undefined ? null : String(application),
  };
}

/** Write a check as text, so that equal checks are found and different ones have an order. */
function checkText({ name, producerId }: EnforcedCheck) {
  return JSON.stringify([name, producerId]);
}

/** Pair a check with its text, under which a map keeps equal checks once. */
function toCheckEntry(check: EnforcedCheck): readonly [string, EnforcedCheck] {
  return [checkText(check), check];
}

/** Order two checks by their texts. */
function compareChecks(left: EnforcedCheck, right: EnforcedCheck) {
  return compareTexts(checkText(left), checkText(right));
}

/** Join the checks of all rules, because GitHub enforces every rule. */
function joinChecks(rules: readonly CheckRule[]): readonly EnforcedCheck[] {
  const checks = rules.flatMap(requiredChecksOf).map(toEnforcedCheck);

  return [...new Map(checks.map(toCheckEntry)).values()].toSorted(compareChecks);
}

/** Keep the methods that every rule permits. Without a rule none is excluded. */
function joinMethods(rules: readonly ReviewRule[]): readonly MergeMethod[] {
  /** Match a method that no rule excludes. */
  function isPermitted(method: MergeMethod) {
    /** Look the method up in one rule. A rule without the list limits no method. */
    function permits({ allowed_merge_methods: allowed }: ReviewRule) {
      return allowed === undefined || allowed.includes(method);
    }

    return rules.every(permits);
  }

  return githubMethods.filter(isPermitted);
}

/** Translate what one ruleset says about a bypass. Any word but "never" can permit one. */
function bypassOf({ current_user_can_bypass: bypass }: Ruleset): Bypass {
  if (bypass === undefined) {
    return "unknown";
  }

  return bypass === "never" ? "never" : "possible";
}

/** Join the answers of all rulesets. One that does not tell leaves the whole answer open. */
function joinBypasses(bypasses: readonly Bypass[]): Bypass {
  if (bypasses.includes("unknown")) {
    return "unknown";
  }

  return bypasses.includes("possible") ? "possible" : "never";
}

/** Select the ruleset that contains a rule. */
function rulesetOf({ ruleset_id: id }: BranchRule) {
  return id;
}

/** Join all rules into the shared form. The strictest rule decides each field. */
function toTargetRules({ all, reviews, checks }: BranchRules, bypass: Bypass): TargetRules {
  const rules = {
    upToDate: checks.some(isStrict),
    checks: joinChecks(checks),
    approvals: Math.max(0, ...reviews.map(approvalsOf)),
    resolvedDiscussions: reviews.some(requiresResolution),
    methods: joinMethods(reviews),
    queue: all.some(isQueue),
    bypass,
  };

  return {
    ...rules,
    // No field shows an unknown rule or the withdrawal of approvals, but a change must be noticed.
    digest: jsonDigest({
      ...rules,
      rules: ruleTexts(all),
    }),
  };
}

/** Translate a reference to its identifier. A deleted repository or account has none. */
function idOf(reference: PullRequest["merged_by"]) {
  return reference === null ? null : String(reference.id);
}

/** Translate how a pull request entered its target. */
function mergeOf({ merged, merge_commit_sha: revision, merged_by: account }: PullRequest):
  /** The pull request says how it was merged, or that it was not. */
  | MergeState["merged"]
  /** The pull request is merged, but names no commit. */
  | undefined {
  // An open pull request can name a commit too, which GitHub prepared to look for a conflict.
  if (!merged) {
    return null;
  }

  if (revision === null) {
    return undefined;
  }

  return {
    revision,
    by: idOf(account),
  };
}

/** Translate a pull request together with its merge and the present tip of its target. */
function toState(pull: PullRequest, merged: MergeState["merged"], targetTip: string): MergeState {
  return {
    state: merged === null ? pull.state : "merged",
    draft: pull.draft,
    mergeable: pull.mergeable,
    head: pull.head.sha,
    sourceRepositoryId: idOf(pull.head.repo),
    targetBranch: pull.base.ref,
    targetTip,
    merged,
  };
}

/** Select the identifier of a commit. */
function shaOf({ sha }: typeof Named.Type) {
  return sha;
}

/** Translate a commit. The parents keep the order in which GitHub lists them. */
function toCommit({ sha, tree, parents, message }: Commit): MergeCommit {
  return {
    revision: sha,
    parents: parents.map(shaOf),
    tree: tree.sha,
    message,
  };
}

/** Build the merge of exactly one head. GitHub would choose a method itself if none were named. */
function mergeRequest(
  path: readonly string[],
  { change, head, title, message }: MergeTerms,
): WriteRequest {
  return {
    method: "PUT",
    segments: [...pullSegments(path, change), "merge"],
    body: {
      sha: head,
      merge_method: "merge",
      commit_title: title,
      commit_message: message,
    },
  };
}

/** Read the commit of an accepted merge, or return nothing for another form. */
function mergedCommit(body: unknown) {
  const answer = decodeMerged(body);

  return Option.isSome(answer) ? answer.value.sha : undefined;
}

/** Detect the refusal with which GitHub hides a resource or reports an absent one. */
function isRefused(failure: ReadRefusal) {
  return failure._tag === "RepositoryFailure" && failure.reason === "Refused";
}

/** Report an absent commit. */
function absentCommit() {
  return Effect.succeed(null);
}

/** Report a ruleset that the account cannot read, so it does not tell anything about a bypass. */
function untoldBypass(): Effect.Effect<Bypass> {
  return Effect.succeed("unknown");
}

/**
 * Speak the wire format of merges of one GitHub installation.
 * @param instance Configured installation, which every failure names.
 * @returns The wire format of its rules, changes and commits. It can build a merge with a new commit
 * and no other write.
 */
export function githubMerge(instance: RepositoryInstance): MergeProvider {
  /** Refuse an answer without quoting it. */
  function invalidReport() {
    return repositoryFailure(instance, "InvalidReport");
  }

  /** Drop the error of a decoding, which can quote the answer. */
  function withoutQuote<A>(decoding: Effect.Effect<A, unknown>) {
    return decoding.pipe(Effect.mapError(invalidReport));
  }

  /** Refuse a path that is not an owner and a name. */
  function requireRepository(path: readonly string[]): Result.Result<void, RepositoryFailure> {
    // A further segment would address another resource of the API.
    return path.length === 2 ? Result.succeed(undefined) : Result.fail(invalidReport());
  }

  /** Read every page of the active rules of a branch and decode the known types. */
  const readBranchRules = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    branch: string,
  ) {
    const entries = yield* readEntries(api, instance, {
      segments: [...repositorySegments(path), "rules", "branches", branch],
      filters: {},
    });

    const all = yield* withoutQuote(decodeBranchRules(entries));

    const reviews = yield* withoutQuote(decodeReviewRules(parametersOf(all, ruleTypes.review)));

    const checks = yield* withoutQuote(decodeCheckRules(parametersOf(all, ruleTypes.check)));

    const found: BranchRules = {
      all,
      reviews,
      checks,
    };

    return found;
  });

  /** Read whether the account can bypass a ruleset, and refuse an answer that shows another one. */
  const readBypass = Effect.fn(function* (api: RepositoryApi, path: readonly string[], id: number) {
    const segments = [...repositorySegments(path), "rulesets", String(id)];

    const found = yield* readReport(api, instance, segments, decodeRuleset);

    if (found.id !== id) {
      return yield* invalidReport();
    }

    return bypassOf(found);
  });

  /** Read every ruleset that the rules name once, and join what they say about a bypass. */
  const readBypasses = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    all: readonly BranchRule[],
  ) {
    /** Read one ruleset. Only a refusal leaves the bypass open, any other failure stays one. */
    function readOrUntold(id: number) {
      return readBypass(api, path, id).pipe(Effect.catchIf(isRefused, untoldBypass));
    }

    const ids = new Set(all.map(rulesetOf));

    return joinBypasses(yield* Effect.forEach(ids, readOrUntold));
  });

  /** Read the active rules of a branch, then the rulesets that they come from. */
  const rules = Effect.fn(function* (api: RepositoryApi, path: readonly string[], branch: string) {
    yield* Effect.fromResult(requireRepository(path));

    const found = yield* readBranchRules(api, path, branch);

    const bypass = yield* readBypasses(api, path, found.all);

    return toTargetRules(found, bypass);
  });

  /** Read the present commit of a branch. */
  const readTip = Effect.fn(function* (api: RepositoryApi, path: readonly string[], ref: string) {
    const found = yield* readReport(api, instance, branchSegments(path, ref), decodeBranch);

    // A host can answer with a name that only begins like the wanted one.
    if (found.ref !== branchPrefix + ref) {
      return yield* invalidReport();
    }

    return found.object.sha;
  });

  /** Read a pull request and then its target. An answer that shows another one is refused. */
  const state = Effect.fn(function* (api: RepositoryApi, path: readonly string[], change: string) {
    yield* Effect.fromResult(requireRepository(path));

    const pull = yield* readReport(api, instance, pullSegments(path, change), decodePull);

    if (String(pull.number) !== change) {
      return yield* invalidReport();
    }

    const entered = yield* Effect.fromResult(requireDecoded(instance, mergeOf(pull)));

    // The pull request can keep naming an earlier commit of its target, so ask the branch.
    const targetTip = yield* readTip(api, path, pull.base.ref);

    return toState(pull, entered, targetTip);
  });

  /** Read whether the head contains the tip. */
  const contains = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    head: string,
    tip: string,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    const segments = [...repositorySegments(path), "compare", `${tip}...${head}`];

    const { status } = yield* readReport(api, instance, segments, decodeComparison);

    return status === "ahead" || status === "identical";
  });

  /** Read a commit that exists and refuse an answer that shows another one. */
  const readCommit = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    sha: string,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    const segments = [...repositorySegments(path), "git", "commits", sha];

    const found = yield* readReport(api, instance, segments, decodeCommit);

    if (found.sha !== sha) {
      return yield* invalidReport();
    }

    return toCommit(found);
  });

  /** Read a commit, or null if GitHub refuses the read. Every other failure stays a failure. */
  function commit(api: RepositoryApi, path: readonly string[], sha: string) {
    return readCommit(api, path, sha).pipe(Effect.catchIf(isRefused, absentCommit));
  }

  return {
    provider: "github",
    rules,
    state,
    contains,
    merge: mergeRequest,
    merged: mergedCommit,
    commit,
  };
}
