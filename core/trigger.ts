import { Schema as S } from "effect";
import { RepositoryAlias, RepositoryBinding } from "./repository.ts";
import { TaskId } from "./vocabulary.ts";

/** Limit the rules of one list and the accounts of one rule. */
const longestList = 50;

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Identify an account as a verified lookup does. A login name can pass to another person. */
const accountId = RepositoryBinding.fields.principalId;

/**
 * Build the schema of one limit.
 * @param minimum Lowest accepted whole number.
 * @param maximum Highest accepted whole number.
 * @returns A schema that accepts whole numbers from the minimum to the maximum, both included.
 */
function countBetween(minimum: number, maximum: number) {
  return S.Int.check(
    S.isBetween({
      minimum,
      maximum,
    }),
  );
}

/** Declare the fields that every kind of rule has. */
const common = {
  /** Identify the rule within its list. The ID is a part of the identity of a started run. */
  id: S.String.check(S.isPattern(/^[a-z][a-z0-9-]{0,63}$/u)),

  /** Name the host whose objects the rule judges. */
  provider: S.Literals([
    /** The repository is at GitHub. */
    "github",
    /** The repository is at GitLab. */
    "gitlab",
  ]),

  /** Name the configured repository by its alias, never by an address. */
  repository: RepositoryAlias,

  /** Say whether the rule is in use. There is no default, so every rule states it. */
  enabled: S.Boolean,

  /** List the accounts whose issues or changes the rule accepts, up to 50. */
  initiators: S.NonEmptyArray(accountId).check(S.isMaxLength(longestList)),
};

/** Start one run for an issue. No other kind of rule can start a run. */
const issueRule = S.Struct({
  /** Supply the ID, the host, the repository, the switch and the accepted accounts. */
  ...common,

  /** Select the issues of the repository. */
  event: S.Literal("issue"),

  /** Name the task of the run. Settings are resolved for known tasks only. */
  taskId: TaskId,

  /** Optionally name the profile of the run. */
  profile: S.optionalKey(text),

  /** Limit what the rule can start. */
  limits: S.Struct({
    /** Limit the runs of the rule that are not finished, from 1 to 10. */
    active: countBetween(1, 10),

    /** Limit the starts within one window, from 1 to 20. */
    starts: countBetween(1, 20),

    /** Supply the length of the window in seconds, from one minute to one day. */
    windowSeconds: countBetween(60, 86_400),

    /** Limit how often one start is submitted, from 1 to 5. */
    attempts: countBetween(1, 5),
  }),
});

/** Refresh the linked runs when a change was updated. */
const changeRule = S.Struct({
  /** Supply the ID, the host, the repository, the switch and the accepted accounts. */
  ...common,

  /** Select the pull requests or merge requests of the repository. */
  event: S.Literal("change"),
});

/** Refresh the linked runs when a change received commits. */
const pushRule = S.Struct({
  /** Supply the ID, the host, the repository, the switch and the accepted accounts. */
  ...common,

  /** Select the pushes to the repository. The author of the change counts as the initiator. */
  event: S.Literal("push"),
});

/** Refresh the linked runs when a workflow reported progress at the head of a change. */
const ciRule = S.Struct({
  /** Supply the ID, the host, the repository, the switch and the accepted accounts. */
  ...common,

  /** Select the workflow runs of the repository. */
  event: S.Literal("ci"),

  /** Name the workflow by its path at GitHub, or by the source of the pipeline at GitLab. */
  workflow: text,
});

/** Declare which events of a host may start or refresh a run. A rule grants no permission. */
export const TriggerRule = S.Union([
  /** Start a run for an issue. */
  issueRule,
  /** Refresh runs after an update of their change. */
  changeRule,
  /** Refresh runs after a push to their change. */
  pushRule,
  /** Refresh runs after progress of a workflow. */
  ciRule,
]);

/** Receive one decoded rule. */
export type TriggerRule = typeof TriggerRule.Type;

/** Receive the only kind of rule that can start a run. */
export type IssueRule = typeof issueRule.Type;

/** Receive a rule that can only refresh runs. */
type RefreshRule = Exclude<TriggerRule, IssueRule>;

/** Read the ID that names a rule within its list. */
function ruleId({ id }: TriggerRule) {
  return id;
}

/** Refuse one ID for two rules. They would claim the same run for one object. */
function hasDistinctIds(rules: readonly TriggerRule[]) {
  return new Set(rules.map(ruleId)).size === rules.length;
}

/** Supply up to 50 rules with distinct IDs. */
export const Triggers = S.Array(TriggerRule).check(
  S.isMaxLength(longestList),
  S.makeFilter(hasDistinctIds),
);

/** Reject undeclared fields, since a dropped one could be a limit that somebody relies on. */
const strict = {
  onExcessProperty: "error",
} as const;

/** Decode a list of rules, returning a schema failure for any other shape. */
export const decodeTriggers = S.decodeUnknownResult(Triggers, strict);

/** Identify an object across all hosts, since two hosts can assign the same repository ID. */
export type TriggerObject = {
  /** Name the installation by the address of its API. */
  readonly apiRoot: string;

  /** Supply the immutable ID of the configured repository. */
  readonly repositoryId: string;

  /** Name the object within the repository, such as `issue/7` or `change/7`. */
  readonly object: string;
};

/** Receive what a host reported about one attempt of a workflow. */
export type WorkflowFacts = {
  /** Receive the path of the workflow at GitHub, or the source of the pipeline at GitLab. */
  readonly workflow: string;

  /** Receive the decimal ID of the run as text, because it can exceed a safe integer. */
  readonly runId: string;

  /** Receive the commit that the run checks. */
  readonly sha: string;

  /** Receive the number of the attempt, counted from 1. */
  readonly attempt: number;

  /** Receive how far the attempt is. */
  readonly progress:
    /** The attempt waits for its start. */
    | "queued"
    /** The attempt has started and has not ended. */
    | "running"
    /** The attempt has ended. */
    | "completed";

  /** Receive how the attempt ended. */
  readonly conclusion:
    /** The host reports this word for the completed attempt. */
    | string
    /** The attempt is not completed. */
    | null;
};

/** Receive what a host reported about an issue. No field can carry a text of its author. */
export type IssueFacts = {
  /** Distinguish an issue from a change. */
  readonly _tag: "issue";

  /** Receive the immutable ID of the repository that holds the issue. */
  readonly repositoryId: string;

  /** Receive the number of the issue within its repository. */
  readonly number: number;

  /** Receive the account that wrote the issue. */
  readonly authorId:
    /** The host names this account. */
    | string
    /** The host names no author. */
    | null;

  /** Receive the present state of the issue. */
  readonly state:
    /** The issue is open. */
    | "open"
    /** The issue is closed. */
    | "closed";

  /** Learn whether Tessera wrote the issue. The account alone does not prove it. */
  readonly own: boolean;
};

/** Receive what a host reported about a change. No field can carry a text of its author. */
export type ChangeFacts = {
  /** Distinguish a change from an issue. */
  readonly _tag: "change";

  /** Receive the immutable ID of the repository that would receive the commits. */
  readonly repositoryId: string;

  /** Receive the number of the change within its target repository. */
  readonly number: number;

  /** Receive the account that opened the change. */
  readonly authorId:
    /** The host names this account. */
    | string
    /** The host names no author. */
    | null;

  /** Receive the present state of the change. */
  readonly state:
    /** The change is open. */
    | "open"
    /** The change was closed without a merge. */
    | "closed"
    /** The change was merged. */
    | "merged";

  /** Receive the present head commit of the change. */
  readonly head: string;

  /** Receive the immutable ID of the repository that contains the commits. */
  readonly sourceRepositoryId:
    /** The commits are in this repository. */
    | string
    /** The host names no source, for example after the deletion of a fork. */
    | null;

  /** List the known workflow runs in any order, also those of an earlier head. */
  readonly runs: readonly WorkflowFacts[];
};

/** Name why an object is settled without any effect. No reason contains a value of the host. */
export type TriggerIgnored =
  /** No rule matches the repository and the event. */
  | "no-rule"
  /** The rule is switched off. */
  | "disabled"
  /** Nothing proves that the provider is read correctly. */
  | "unproven-reader"
  /** The object belongs to another repository, or its kind is not that of the rule. */
  | "repository"
  /** Tessera wrote the issue itself. */
  | "own"
  /** The rule does not list the author, or the host names none. */
  | "actor"
  /** The issue or the change is not open. */
  | "closed"
  /** The commits come from another repository, or from an unknown one. */
  | "untrusted-fork"
  /** The named workflow has no run at the present head. */
  | "workflow"
  /** Tessera linked no run to the change. */
  | "unlinked"
  /** The rule behind a waiting start is gone or changed. */
  | "rule-changed";

/** Name why an object stays open for a later attempt. Only the flow gives these reasons. */
export type TriggerDeferred =
  /** The host gave no usable answer, or the start was not confirmed. */
  | "unreadable"
  /** The present permissions do not allow the read or the start. */
  | "denied"
  /** The rule has reached a limit of its starts. */
  | "limit"
  /** Another actor holds the waiting start. */
  | "claimed"
  /** The start was submitted as often as the rule permits. */
  | "attempts";

/** Submit one ordinary start command. The run still waits for its human approval. */
type StartDecision = {
  /** Select the start of a run. */
  readonly _tag: "start";
};

/** Save new evidence for runs that Tessera already linked to the change. */
type RefreshDecision = {
  /** Select the refresh of linked runs. */
  readonly _tag: "refresh";

  /** List every linked run in the order in which the caller supplied them. */
  readonly runIds: readonly [string, ...string[]];

  /** Supply the evidence to save. Equal facts give equal evidence, whatever their order is. */
  readonly evidence: {
    /** Supply the head commit that the evidence belongs to. */
    readonly head: string;

    /** Record the state of the change. Only an open one is refreshed. */
    readonly state: "open";

    /** List the runs of the named workflow at this head. Only a CI rule supplies any. */
    readonly runs: readonly WorkflowFacts[];
  };
};

/** Settle the object without any effect. */
type IgnoreDecision = {
  /** Select no effect. */
  readonly _tag: "ignore";

  /** Name the first check that failed. */
  readonly reason: TriggerIgnored;
};

/** Say what one rule does with one object. */
export type TriggerDecision =
  /** Start a run. Only an issue rule gives this decision. */
  | StartDecision
  /** Refresh the linked runs. Every other rule gives this decision. */
  | RefreshDecision
  /** Do nothing for the named reason. */
  | IgnoreDecision;

/** Supply everything that a decision is made from. */
type TriggerCase = {
  /** Supply a rule that passed the screen. */
  readonly rule: TriggerRule;

  /** Identify the object that the host was asked for. */
  readonly object: TriggerObject;

  /** Supply what the host answered. */
  readonly facts:
    /** The answer describes an issue. */
    | IssueFacts
    /** The answer describes a change. */
    | ChangeFacts;

  /** List the runs that Tessera linked to the change. An issue rule does not use them. */
  readonly linkedRunIds: readonly string[];
};

/**
 * Judge a rule before anything is read from its host.
 * @param rule Decoded rule.
 * @param reader Whether the reads of the provider are proven.
 * @returns The first reason against the rule, or null if the host may be read for it.
 */
export function screenRule(
  { enabled }: TriggerRule,
  reader:
    /** The reads were tested with the live host, or a test controls the host. */
    | "proven"
    /** Nothing shows that the reads are correct. */
    | "unproven",
):
  /** The rule is switched off. */
  | "disabled"
  /** The reads of the provider are not proven. */
  | "unproven-reader"
  /** Nothing speaks against the rule. */
  | null {
  if (!enabled) {
    return "disabled";
  }

  return reader === "proven" ? null : "unproven-reader";
}

/** Settle the object for one reason. */
function ignore(reason: TriggerIgnored): IgnoreDecision {
  return {
    _tag: "ignore",
    reason,
  };
}

/** Detect an author whom the rule lists. An unknown author is never one of them. */
function isInitiator({ initiators }: TriggerRule, authorId: IssueFacts["authorId"]) {
  return authorId !== null && initiators.includes(authorId);
}

/** Check what every object needs, which is a listed author and an open state. */
function objectRefusal(
  rule: TriggerRule,
  { authorId, state }: TriggerCase["facts"],
):
  /** The rule does not list the author. */
  | "actor"
  /** The object is not open. */
  | "closed"
  /** Neither the author nor the state speaks against the object. */
  | null {
  if (!isInitiator(rule, authorId)) {
    return "actor";
  }

  return state === "open" ? null : "closed";
}

/** Decide about an issue. The decision is a start or nothing, never a refresh. */
function decideStart(
  rule: IssueRule,
  facts: IssueFacts,
):
  /** Every check passed. */
  | StartDecision
  /** A check failed. */
  | IgnoreDecision {
  // The account of Tessera can be a listed initiator, so the author check would not stop a loop.
  if (facts.own) {
    return ignore("own");
  }

  const refusal = objectRefusal(rule, facts);

  if (refusal !== null) {
    return ignore(refusal);
  }

  return {
    _tag: "start",
  };
}

/** Detect commits from outside the target repository. An unknown source counts as outside. */
function comesFromFork({ sourceRepositoryId, repositoryId }: ChangeFacts) {
  return sourceRepositoryId !== repositoryId;
}

/**
 * Compare two decimal IDs without a conversion, because a number could round a long one.
 * @param left Decimal ID without leading zeros.
 * @param right Decimal ID without leading zeros.
 * @returns A negative number if the left ID is smaller, a positive one if it is larger, or zero.
 */
function compareDecimalIds(left: string, right: string) {
  if (left.length !== right.length) {
    return left.length - right.length;
  }

  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/** Order workflow runs by their ID, and the attempts of one run by their number. */
function byRunAndAttempt(left: WorkflowFacts, right: WorkflowFacts) {
  const runOrder = compareDecimalIds(left.runId, right.runId);

  return runOrder === 0 ? left.attempt - right.attempt : runOrder;
}

/** Collect the workflow runs that the rule saves, in a fixed order. Only a CI rule saves any. */
function evidenceRuns(rule: RefreshRule, { head, runs }: ChangeFacts): readonly WorkflowFacts[] {
  if (rule.event !== "ci") {
    return [];
  }

  const { workflow } = rule;

  /** Match the named workflow at the present head. A run of an earlier head proves nothing now. */
  function isPresentRun(run: WorkflowFacts) {
    return run.workflow === workflow && run.sha === head;
  }

  return runs.filter(isPresentRun).toSorted(byRunAndAttempt);
}

/** Detect a CI rule whose workflow has no run to save. The other rules need none. */
function lacksWorkflowRun({ event }: RefreshRule, runs: readonly WorkflowFacts[]) {
  return event === "ci" && runs.length === 0;
}

/** Decide about a change. The decision is a refresh or nothing, never a start. */
function decideRefresh(
  rule: RefreshRule,
  facts: ChangeFacts,
  linkedRunIds: TriggerCase["linkedRunIds"],
):
  /** Every check passed. */
  | RefreshDecision
  /** A check failed. */
  | IgnoreDecision {
  const refusal = objectRefusal(rule, facts);

  if (refusal !== null) {
    return ignore(refusal);
  }

  if (comesFromFork(facts)) {
    return ignore("untrusted-fork");
  }

  const runs = evidenceRuns(rule, facts);

  if (lacksWorkflowRun(rule, runs)) {
    return ignore("workflow");
  }

  const [firstRunId, ...otherRunIds] = linkedRunIds;

  if (firstRunId === undefined) {
    return ignore("unlinked");
  }

  return {
    _tag: "refresh",
    runIds: [firstRunId, ...otherRunIds],
    evidence: {
      head: facts.head,
      state: "open",
      runs,
    },
  };
}

/**
 * Decide what a rule does with an object that was just read from its host. The first failed check
 * names the reason. A decision is no permission, so its effect still needs the present grants.
 */
export function decideTrigger({ rule, object, facts, linkedRunIds }: TriggerCase): TriggerDecision {
  if (facts.repositoryId !== object.repositoryId) {
    return ignore("repository");
  }

  // An object of the other kind is not one that the rule names, whatever its number is.
  if (rule.event === "issue") {
    return facts._tag === "issue" ? decideStart(rule, facts) : ignore("repository");
  }

  return facts._tag === "change" ? decideRefresh(rule, facts, linkedRunIds) : ignore("repository");
}
