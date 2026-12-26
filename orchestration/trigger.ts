import { Data, Effect, Result } from "effect";
import {
  decideTrigger,
  screenRule,
  type IssueRule,
  type TriggerDecision,
  type TriggerDeferred,
  type TriggerIgnored,
  type TriggerObject,
  type TriggerRule,
  type WorkflowFacts,
} from "../core/trigger.ts";
import { jsonDigest } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import type { EventKind } from "../policies/subscription.ts";
import type { RepositoryRefusal } from "../runtime/repository-host.ts";
import type { FactsRequest, ObjectFacts } from "../runtime/trigger-facts.ts";

/** Limit the linked changes that one event of a whole repository reaches. */
const mostLinkedChanges = 20;

/** Limit the digest in an ID to 160 bits, so that the ID stays short and still unique. */
const idDigits = 40;

/** Report that the store, the inbox or the rules gave no answer. It carries no detail. */
export class TriggerUnavailable extends Data.TaggedError("TriggerUnavailable") {}

/** Run one step that can only succeed or be repeated later. */
type Step<A> = Effect.Effect<A, TriggerUnavailable>;

/** Identify what one rule does with one object of a repository. */
type ObjectKey = {
  /** Identify the project of the rule. */
  readonly projectId: string;

  /** Identify the rule within the project. */
  readonly ruleId: string;

  /** Name the installation by the address of its API. */
  readonly apiRoot: string;

  /** Supply the immutable ID of the repository within the installation. */
  readonly repositoryId: string;

  /** Name the object within the repository, such as `issue/7` or `change/7`. */
  readonly object: string;
};

/** Identify a repository across all hosts, since two hosts can assign the same ID. */
type RepositoryKey = Pick<
  ObjectKey,
  /** The address of the API names the installation. */
  | "apiRoot"
  /** The immutable ID names the repository within the installation. */
  | "repositoryId"
>;

/** Identify one change across all hosts. */
type ChangeKey = RepositoryKey & {
  /** Supply the number of the change within its target repository. */
  readonly number: number;
};

/** Identify the evidence that one rule saves for one run. */
type EvidenceKey = ObjectKey & {
  /** Identify the linked run. */
  readonly runId: string;
};

/** Supply the fields of an ordinary start command. It has no field for a text of the host. */
export type StartCommand = Readonly<Record<string, string>>;

/** Name how a claim ended. */
type Settlement =
  /** The run of the claim exists. */
  | "started"
  /** The claim ended without a run, so another one may replace it. */
  | "cancelled";

/** Receive the one claimed start of an object. */
type Claim = {
  /** Identify the actor who claimed the start. */
  readonly actorId: string;

  /** Receive the digest of the rule under which the start was claimed. */
  readonly ruleDigest: string;

  /** Receive the saved command. A repeated submission must send exactly this one. */
  readonly command: StartCommand;

  /** Receive where the claim stands. */
  readonly state:
    /** The start may have been submitted, and nothing has confirmed its run yet. */
    | "pending"
    /** The claim has ended. */
    | Settlement;

  /** Identify the run that the command starts. */
  readonly runId: string;

  /** Identify the execution that the command starts. */
  readonly executionId: string;

  /** Receive how often the command was given out, counted from 1. */
  readonly attempts: number;
};

/** Supply a start that the actor of the session wants to claim. */
type NewClaim = Pick<
  Claim,
  /** The claim belongs to this actor. */
  | "actorId"
  /** The claim is valid for this content of the rule only. */
  | "ruleDigest"
  /** The run shows later whether the start succeeded. */
  | "runId"
  /** The execution shows later whether the run is finished. */
  | "executionId"
  /** The command is saved before anybody submits it. */
  | "command"
> & {
  /** Supply the present limits of the rule. */
  readonly limits: IssueRule["limits"];
};

/** Receive the answer to a claim. */
type StartAnswer =
  /** The object has a claim. */
  | {
      /** Say what the flow does with the claim. */
      readonly _tag:
        /** The flow submits the saved command. */
        | "claimed"
        /** The flow submits nothing. */
        | "existing";

      /** Receive the claim as it is stored now. */
      readonly claim: Claim;
    }
  /** The flow submits nothing, and nothing was written. */
  | {
      /** Name the limit that is reached. */
      readonly _tag:
        /** The rule has no free place for another start. */
        | "limit"
        /** The command was given out as often as the rule permits. */
        | "attempts";
    };

/** Receive the decision to refresh the linked runs of a change. */
type RefreshDecision = Extract<
  TriggerDecision,
  {
    /** Only this decision supplies evidence. */
    readonly _tag: "refresh";
  }
>;

/** Supply what one read of the host found. */
type EvidenceWrite = {
  /** Supply the number that `nextRead` gave before the host was read. */
  readonly sequence: number;

  /** Supply the digest of the evidence. Equal evidence must have an equal digest. */
  readonly digest: string;

  /** Supply the evidence itself. */
  readonly evidence: RefreshDecision["evidence"];
};

/** Say what a write of evidence changed. */
type EvidenceAnswer =
  /** The row holds this evidence now. */
  | "recorded"
  /** The row held this evidence before. */
  | "same"
  /** The row comes from this read or a later one, so nothing changed. */
  | "late";

/** Receive the last evidence that one rule saved for a run. */
type StoredEvidence = Omit<
  EvidenceKey,
  /** The reader named the project. */
  "projectId"
> & {
  /** Receive the head commit that the evidence belongs to. */
  readonly head: string;

  /** Receive the workflow runs at this head. */
  readonly runs: readonly WorkflowFacts[];

  /** Receive the time at which this evidence was first stored, in epoch milliseconds. */
  readonly observedAt: number;
};

/** Name what a decision is about. */
type Subject = Omit<
  ObjectKey,
  /** The rule can be missing. */
  | "ruleId"
  /** The object can be missing. */
  | "object"
> & {
  /** Identify the rule that decided. */
  readonly ruleId:
    /** This rule decided. */
    | string
    /** No rule was asked. */
    | null;

  /** Name the object that was judged. */
  readonly object:
    /** The decision is about this object. */
    | string
    /** The event reached no object. */
    | null;
};

/** Supply one decision for the log. It has no field for a text of the host. */
type NewDecision = Subject & {
  /** Say what was done. */
  readonly outcome:
    /** The rule decided. */
    | TriggerDecision["_tag"]
    /** The object stays open for a later attempt. */
    | "defer";

  /** Say why nothing was done. */
  readonly reason:
    /** The object is settled without any effect. */
    | TriggerIgnored
    /** The object waits for a later attempt. */
    | TriggerDeferred
    /** The decision had an effect, so it needs no reason. */
    | null;

  /** Identify the run that was started or refreshed. */
  readonly runId:
    /** The decision concerns this run. */
    | string
    /** No run was started or refreshed. */
    | null;
};

/** Receive one recorded decision. */
type StoredDecision = Omit<
  NewDecision,
  /** The reader named the project. */
  "projectId"
> & {
  /** Receive the time of the decision in epoch milliseconds. */
  readonly recordedAt: number;
};

/** Receive one execution of a run. */
type RunExecution = {
  /** Identify the run. */
  readonly runId: string;

  /** Identify the execution within the run. */
  readonly executionId: string;
};

/** Keep the progress of the flow across restarts. Every step commits before it returns. */
export type TriggerStore = {
  /** Claim the one start of an object before its command is submitted. */
  readonly claimStart: (key: ObjectKey, claim: NewClaim) => Step<StartAnswer>;

  /** Settle the claim of an object by looking for its run. */
  readonly settleClaim: (key: ObjectKey) => Step<
    /** The claim ended this way, now or earlier. */
    | Settlement
    /** The object has no claim. */
    | null
  >;

  /** Take the number of a read directly before the host is asked. */
  readonly nextRead: () => Step<number>;

  /** Save what a refresh found for one linked run, unless a later read saved it already. */
  readonly recordEvidence: (key: EvidenceKey, write: EvidenceWrite) => Step<EvidenceAnswer>;

  /** Read the last evidence of one run. */
  readonly readEvidence: (projectId: string, runId: string) => Step<readonly StoredEvidence[]>;

  /** Find the runs that published a change. */
  readonly linkedRuns: (projectId: string, change: ChangeKey) => Step<readonly string[]>;

  /** List up to `count` published changes of a repository, the longest wait first. */
  readonly linkedChanges: (
    projectId: string,
    repository: RepositoryKey,
    count: number,
  ) => Step<readonly number[]>;

  /** Add one decision to the log. */
  readonly recordDecision: (decision: NewDecision) => Step<void>;

  /** Read up to `count` decisions of a project, the newest first. */
  readonly readDecisions: (projectId: string, count: number) => Step<readonly StoredDecision[]>;

  /** List the executions of the named runs. */
  readonly runExecutions: (
    projectId: string,
    runIds: readonly string[],
  ) => Step<readonly RunExecution[]>;
};

/** Describe one configured repository. */
type Site = {
  /** Name the repository as the rules and the access policy know it. */
  readonly alias: string;

  /** Name the host of the repository. */
  readonly provider: TriggerRule["provider"];

  /** Name the installation by the address of its API. */
  readonly apiRoot: string;

  /** Supply the immutable ID of the repository within the installation. */
  readonly repositoryId: string;

  /** Say whether the reads of the host are proven. */
  readonly reader:
    /** The reads were tested with the live host, or a test controls the host. */
    | "proven"
    /** Nothing shows that the reads are correct. */
    | "unproven";
};

/** Ask a host for the present facts of one object. */
type WantedFacts = Pick<
  FactsRequest,
  /** The alias names the configured repository. */
  | "alias"
  /** The object is an issue or a change of this repository. */
  | "object"
  /** The workflow is named for a CI rule only. */
  | "workflow"
>;

/** Receive the result of an ordinary start. */
type SubmitAnswer =
  /** The run exists. */
  | "started"
  /** The present permissions do not allow the start. */
  | "denied"
  /** The request ID belongs to another command. */
  | "conflict"
  /** Nothing confirms the start, and the run can exist anyway. */
  | "unavailable";

/** Supply everything that the flow trusts. It holds no way to write to a host. */
export type TriggerSession = {
  /** Identify the project whose rules apply. */
  readonly projectId: string;

  /** Identify the actor who reads the host and starts the runs. */
  readonly actorId: string;

  /** Read the rules that are active now. The flow asks again for each object. */
  readonly rules: Step<readonly TriggerRule[]>;

  /** List the configured repositories. */
  readonly sites: readonly Site[];

  /** Read the present facts of one object under the present permissions of the actor. */
  readonly readFacts: (request: WantedFacts) => Effect.Effect<ObjectFacts, RepositoryRefusal>;

  /** Submit an ordinary start. A repeated command must give the result of the first one. */
  readonly submit: (command: StartCommand) => Effect.Effect<SubmitAnswer>;

  /** Supply the durable progress of the flow. */
  readonly store: TriggerStore;
};

/** Receive one accepted entry that nobody handled yet. */
type OpenEntry = {
  /** Receive the ID that settles the entry. */
  readonly id: string;

  /** Receive what the delivery reported. */
  readonly kind: EventKind;

  /** Name the installation by the address of its API. */
  readonly apiRoot: string;

  /** Supply the immutable ID of the repository within the installation. */
  readonly repositoryId: string;

  /** Receive the object of the event. */
  readonly object:
    /** The event belongs to this object, such as `issue/7`. */
    | string
    /** The event names no object. */
    | null;
};

/** Supply the inbox that one drain empties. */
export type TriggerInbox = {
  /** Read the accepted entries that are open now, the oldest first. */
  readonly entries: Step<readonly OpenEntry[]>;

  /** Mark one entry as handled. */
  readonly settle: (id: string) => Step<void>;
};

/** Report an object that has its run. */
type StartOutcome = {
  /** Select a start. */
  readonly _tag: "start";

  /** Identify the run. It still waits for its human approval. */
  readonly runId: string;

  /** Say whether the run existed before, so that nothing was submitted now. */
  readonly repeated: boolean;
};

/** Report a change whose linked runs were refreshed. */
type RefreshOutcome = {
  /** Select a refresh. */
  readonly _tag: "refresh";

  /** List every linked run. */
  readonly runIds: readonly string[];

  /** Say whether at least one run received new evidence. */
  readonly changed: boolean;
};

/** Report a subject that is settled without any effect. */
type IgnoreOutcome = {
  /** Select no effect. */
  readonly _tag: "ignore";

  /** Say why nothing was done. */
  readonly reason: TriggerIgnored;
};

/** Report an object that stays open for a later attempt. */
type DeferOutcome = {
  /** Select a later attempt. */
  readonly _tag: "defer";

  /** Say what prevented the effect. */
  readonly reason: TriggerDeferred;
};

/** Say what was done with a subject. */
type Verdict =
  /** The object has its run. */
  | StartOutcome
  /** The linked runs have the present evidence. */
  | RefreshOutcome
  /** Nothing is left to do. */
  | IgnoreOutcome
  /** The entries of the object stay open. */
  | DeferOutcome;

/** Name the rule and the object of an outcome. */
type OutcomeSubject = Pick<
  Subject,
  /** The rule is null if none was asked. */
  | "ruleId"
  /** The object is null if the event reached none. */
  | "object"
>;

/** Receive what one rule did with one object. */
export type TriggerOutcome = OutcomeSubject & Verdict;

/** Pair a rule with the object that it judges. */
type RuleCase = {
  /** Supply what the flow trusts. */
  readonly session: TriggerSession;

  /** Supply the rule in its present form. */
  readonly rule: TriggerRule;

  /** Supply the repository that both the rule and the object name. */
  readonly site: Site;

  /** Identify the rule and the object. */
  readonly key: ObjectKey;
};

/** Hold one answer of the host. */
type Reading = {
  /** Supply the number that was taken before the read. */
  readonly sequence: number;

  /** Supply what the host answered. */
  readonly facts: ObjectFacts;
};

/** Collect the open entries that one evaluation answers. */
type EntryGroup = RepositoryKey & {
  /** Name the object of the entries. */
  readonly object:
    /** The entries belong to this object. */
    | string
    /** The entries reach the linked changes of the repository. */
    | null;

  /** Collect what the entries reported. */
  readonly kinds: ReadonlySet<EventKind>;

  /** List the entries in the order of the inbox. */
  readonly ids: readonly string[];
};

/**
 * Name the one start of a rule for an object. No part depends on a delivery, so every event of the
 * object gives the same command.
 * @param projectId Project of the rule.
 * @param ruleId ID of the rule within the project.
 * @param object Object at its installation and repository.
 * @returns The SHA-256 digest of all parts and the three IDs that start with it.
 */
export function triggerKey(
  projectId: string,
  ruleId: string,
  { apiRoot, repositoryId, object }: TriggerObject,
) {
  const digest = jsonDigest([projectId, ruleId, apiRoot, repositoryId, object]);

  const suffix = digest.slice(0, idDigits);

  return {
    digest,
    runId: `RUN-trigger-${suffix}`,
    executionId: `EXEC-trigger-${suffix}`,
    requestId: `REQUEST-trigger-${suffix}`,
  };
}

/**
 * Identify the content of a rule, so that a claim of an older content is recognized.
 * @param rule Decoded rule. The decoder gives its fields a fixed order.
 * @returns Lowercase SHA-256 hex digest of every field.
 */
export function ruleDigest(rule: TriggerRule) {
  return jsonDigest(rule);
}

/** Record that a subject is settled without any effect. */
const ignore = Effect.fn(function* (store: TriggerStore, subject: Subject, reason: TriggerIgnored) {
  yield* store.recordDecision({
    ...subject,
    outcome: "ignore",
    reason,
    runId: null,
  });

  const outcome: TriggerOutcome = {
    _tag: "ignore",
    ruleId: subject.ruleId,
    object: subject.object,
    reason,
  };

  return outcome;
});

/** Record that an object waits for a later attempt. */
const defer = Effect.fn(function* (store: TriggerStore, key: ObjectKey, reason: TriggerDeferred) {
  yield* store.recordDecision({
    ...key,
    outcome: "defer",
    reason,
    runId: null,
  });

  const outcome: TriggerOutcome = {
    _tag: "defer",
    ruleId: key.ruleId,
    object: key.object,
    reason,
  };

  return outcome;
});

/** Report the run that a rule has for an object. */
function startOutcome(
  { ruleId, object }: ObjectKey,
  runId: string,
  repeated: boolean,
): TriggerOutcome {
  return {
    _tag: "start",
    ruleId,
    object,
    runId,
    repeated,
  };
}

/** Take the only kind of rule that can start a run. Any other one is a defect of the decision. */
function requireIssueRule(rule: TriggerRule): Effect.Effect<IssueRule> {
  if (rule.event !== "issue") {
    return Effect.die(Error("Only an issue rule can start a run."));
  }

  return Effect.succeed(rule);
}

/** Name the profile in a command only if the rule names one. */
function profileField({ profile }: IssueRule): StartCommand {
  if (profile === undefined) {
    return {};
  }

  return {
    profile,
  };
}

/** Build the claim of a start. Its command names the issue and holds no text of the host. */
function wantedClaim({ session, site, key }: RuleCase, rule: IssueRule, number: number): NewClaim {
  const { projectId, actorId } = session;

  const { runId, executionId, requestId } = triggerKey(projectId, rule.id, key);

  const command: StartCommand = {
    projectId,
    actorId,
    taskId: rule.taskId,
    runId,
    executionId,
    requestId,
    issue: `${site.alias}#${number}`,
    ...profileField(rule),
  };

  return {
    actorId,
    ruleDigest: ruleDigest(rule),
    limits: rule.limits,
    runId,
    executionId,
    command,
  };
}

/** Name why a submission did not confirm its run. */
function submitRefusal(
  answer: Exclude<
    SubmitAnswer,
    /** A confirmed run needs no reason. */
    "started"
  >,
): TriggerDeferred {
  return answer === "denied" ? "denied" : "unreadable";
}

/** Submit the saved command of a claim, and settle the claim once its run is confirmed. */
const submitClaim = Effect.fn(function* ({ session, key }: RuleCase, { command, runId }: Claim) {
  const { store } = session;

  const answer = yield* session.submit(command);

  // The claim stays pending, because an unconfirmed command can still have created its run.
  if (answer !== "started") {
    return yield* defer(store, key, submitRefusal(answer));
  }

  yield* store.settleClaim(key);

  yield* store.recordDecision({
    ...key,
    outcome: "start",
    reason: null,
    runId,
  });

  return startOutcome(key, runId, false);
});

/** End a pending claim of an older rule, so that a later event can claim under the present one. */
const withdrawClaim = Effect.fn(function* ({ session, key }: RuleCase, runId: string) {
  const { store } = session;

  const settlement = yield* store.settleClaim(key);

  // The run can appear between the two answers of the store, and it then counts as started.
  if (settlement === "started") {
    return startOutcome(key, runId, true);
  }

  return yield* ignore(store, key, "rule-changed");
});

/** Answer for a claim whose command must not be submitted here. */
const answerExisting = Effect.fn(function* (current: RuleCase, { actorId, state, runId }: Claim) {
  const { session, key } = current;

  if (state === "started") {
    return startOutcome(key, runId, true);
  }

  // Only its own actor may submit or withdraw a waiting start.
  if (actorId !== session.actorId) {
    return yield* defer(session.store, key, "claimed");
  }

  return yield* withdrawClaim(current, runId);
});

/** Start the run of an issue. The claim is saved first, so a crash never causes a second run. */
const start = Effect.fn(function* (current: RuleCase, number: number) {
  const { session, key } = current;

  const { store } = session;

  const rule = yield* requireIssueRule(current.rule);

  const answer = yield* store.claimStart(key, wantedClaim(current, rule, number));

  if (!("claim" in answer)) {
    return yield* defer(store, key, answer._tag);
  }

  if (answer._tag === "existing") {
    return yield* answerExisting(current, answer.claim);
  }

  return yield* submitClaim(current, answer.claim);
});

/** Save the evidence for every linked run, and record the refresh if any of it is new. */
const refresh = Effect.fn(function* (
  { session, key }: RuleCase,
  sequence: number,
  { runIds, evidence }: RefreshDecision,
) {
  const { store } = session;

  const write: EvidenceWrite = {
    sequence,
    digest: jsonDigest(evidence),
    evidence,
  };

  /** Save the evidence for one run. */
  function saveFor(runId: string) {
    return store.recordEvidence(
      {
        ...key,
        runId,
      },
      write,
    );
  }

  /** Record the refresh of one run. */
  function recordFor(runId: string) {
    return store.recordDecision({
      ...key,
      outcome: "refresh",
      reason: null,
      runId,
    });
  }

  const answers = yield* Effect.forEach(runIds, saveFor);

  const changed = answers.includes("recorded");

  // Equal or late evidence adds no row, so that repeated events do not fill the log.
  if (changed) {
    yield* Effect.forEach(runIds, recordFor);
  }

  const outcome: TriggerOutcome = {
    _tag: "refresh",
    ruleId: key.ruleId,
    object: key.object,
    runIds,
    changed,
  };

  return outcome;
});

/** Choose the effect of a decision. */
const applyDecision = Effect.fn(function* (
  current: RuleCase,
  { sequence, facts }: Reading,
  decision: TriggerDecision,
) {
  if (decision._tag === "start") {
    return yield* start(current, facts.number);
  }

  if (decision._tag === "refresh") {
    return yield* refresh(current, sequence, decision);
  }

  return yield* ignore(current.session.store, current.key, decision.reason);
});

/** Name what is read for a rule. Only a CI rule needs the runs of a workflow. */
function factsRequest({ rule, site, key }: RuleCase): WantedFacts {
  const request = {
    alias: site.alias,
    object: key.object,
  };

  if (rule.event !== "ci") {
    return request;
  }

  return {
    ...request,
    workflow: rule.workflow,
  };
}

/** Name why an object could not be read, without any detail of the refusal. */
function readRefusal(refusal: RepositoryRefusal): TriggerDeferred {
  return refusal instanceof AccessDenied ? "denied" : "unreadable";
}

/** Find the runs that a refresh concerns. An issue and an issue rule have none. */
function findLinkedRuns(
  { session, rule, key }: RuleCase,
  facts: ObjectFacts,
): Step<readonly string[]> {
  const canRefresh = rule.event !== "issue" && facts._tag === "change";

  if (!canRefresh) {
    return Effect.succeed([]);
  }

  return session.store.linkedRuns(session.projectId, {
    apiRoot: key.apiRoot,
    repositoryId: key.repositoryId,
    number: facts.number,
  });
}

/** Read the object of a rule, decide with its present facts and apply the decision. */
const judgeObject = Effect.fn(function* (current: RuleCase) {
  const { session, rule, key } = current;

  const { store } = session;

  // The number is taken before the read, so that a slow answer cannot replace a newer one.
  const sequence = yield* store.nextRead();

  const read = yield* Effect.result(session.readFacts(factsRequest(current)));

  if (Result.isFailure(read)) {
    return yield* defer(store, key, readRefusal(read.failure));
  }

  const facts = read.success;

  const decision = decideTrigger({
    rule,
    object: key,
    facts,
    linkedRunIds: yield* findLinkedRuns(current, facts),
  });

  const reading: Reading = {
    sequence,
    facts,
  };

  return yield* applyDecision(current, reading, decision);
});

/** Settle an object whose rule did not pass the screen. A disabled rule loses its waiting start. */
const screenOut = Effect.fn(function* (
  { session, rule, key }: RuleCase,
  reason: NonNullable<ReturnType<typeof screenRule>>,
) {
  const { store } = session;

  const canHoldClaim = reason === "disabled" && rule.event === "issue";

  if (!canHoldClaim) {
    return yield* ignore(store, key, reason);
  }

  const settlement = yield* store.settleClaim(key);

  return yield* ignore(store, key, settlement === "cancelled" ? "rule-changed" : reason);
});

/** Judge one rule. The host is read only for a rule that passed the screen. */
const judgeRule = Effect.fn(function* (current: RuleCase) {
  const objection = screenRule(current.rule, current.site.reader);

  if (objection !== null) {
    return yield* screenOut(current, objection);
  }

  return yield* judgeObject(current);
});

/** Find the repository of a rule if it is also the one of the object. */
function siteFor(
  { repository, provider }: TriggerRule,
  sites: readonly Site[],
  { apiRoot, repositoryId }: TriggerObject,
) {
  /** Match the name and the identity together, because one ID can exist at two installations. */
  function isShared(site: Site) {
    const isOfRule = site.alias === repository && site.provider === provider;

    const isOfObject = site.apiRoot === apiRoot && site.repositoryId === repositoryId;

    return isOfRule && isOfObject;
  }

  return sites.find(isShared);
}

/** Pair the object with every rule for its repository and event, in the order of the rules. */
function casesFor(
  session: TriggerSession,
  rules: readonly TriggerRule[],
  { apiRoot, repositoryId, object }: TriggerObject,
  kinds: ReadonlySet<EventKind>,
): readonly RuleCase[] {
  const target: TriggerObject = {
    apiRoot,
    repositoryId,
    object,
  };

  /** Pair one rule with the object, or leave it out. */
  function caseOf(rule: TriggerRule): readonly RuleCase[] {
    const site = siteFor(rule, session.sites, target);

    const isAsked = site !== undefined && kinds.has(rule.event);

    if (!isAsked) {
      return [];
    }

    const key: ObjectKey = {
      projectId: session.projectId,
      ruleId: rule.id,
      ...target,
    };

    return [
      {
        session,
        rule,
        site,
        key,
      },
    ];
  }

  return rules.flatMap(caseOf);
}

/** Walk the rules of one object. An object without a rule gives one outcome of its own. */
const judgeRules = Effect.fn(function* (
  session: TriggerSession,
  object: TriggerObject,
  kinds: ReadonlySet<EventKind>,
) {
  // The rules are read again for each object, so that a disabled one stops within a drain.
  const rules = yield* session.rules;

  const cases = casesFor(session, rules, object, kinds);

  if (cases.length === 0) {
    const subject: Subject = {
      projectId: session.projectId,
      ruleId: null,
      apiRoot: object.apiRoot,
      repositoryId: object.repositoryId,
      object: object.object,
    };

    return [yield* ignore(session.store, subject, "no-rule")];
  }

  return yield* Effect.forEach(cases, judgeRule);
});

/**
 * Judge one object with every rule that names its repository and one of the events. Each call can be
 * repeated: an object has at most one run for each rule, and equal evidence changes nothing.
 * @param session Rules, repositories, host reads, ordinary start and store of one actor.
 * @param object Object at its installation and repository.
 * @param kinds Events that were reported for the object.
 * @returns One outcome for each rule in the order of the rules, or one without a rule. A refusal of
 * the host is an outcome, while a failure of the store ends the call.
 */
export function evaluateObject(
  session: TriggerSession,
  object: TriggerObject,
  kinds: ReadonlySet<EventKind>,
): Effect.Effect<readonly TriggerOutcome[], TriggerUnavailable> {
  return judgeRules(session, object, kinds);
}

/** Judge the linked changes of a repository, because its event does not name the change. */
const judgeLinkedChanges = Effect.fn(function* (
  session: TriggerSession,
  { apiRoot, repositoryId }: RepositoryKey,
  kinds: ReadonlySet<EventKind>,
) {
  const { projectId, store } = session;

  const repository: RepositoryKey = {
    apiRoot,
    repositoryId,
  };

  const numbers = yield* store.linkedChanges(projectId, repository, mostLinkedChanges);

  if (numbers.length === 0) {
    const subject: Subject = {
      projectId,
      ruleId: null,
      ...repository,
      object: null,
    };

    return [yield* ignore(store, subject, "unlinked")];
  }

  /** Judge one change with the rules of the event. */
  function judgeChange(number: number) {
    const change: TriggerObject = {
      ...repository,
      object: `change/${number}`,
    };

    return evaluateObject(session, change, kinds);
  }

  const outcomes = yield* Effect.forEach(numbers, judgeChange);

  return outcomes.flat();
});

/** Name the object that an entry asks to judge. No rule judges a workflow run by itself. */
function judgedObject({ object }: OpenEntry) {
  const isWorkflowRun = object !== null && object.startsWith("run/");

  return isWorkflowRun ? null : object;
}

/** Name the group of an entry by its repository and object. */
function groupName(entry: OpenEntry) {
  return JSON.stringify([entry.apiRoot, entry.repositoryId, judgedObject(entry)]);
}

/** Add an entry to its group, or open the group with it. */
function joinGroup(
  group:
    /** Earlier entries opened the group. */
    | EntryGroup
    /** The entry is the first one of its group. */
    | undefined,
  entry: OpenEntry,
): EntryGroup {
  return {
    apiRoot: entry.apiRoot,
    repositoryId: entry.repositoryId,
    object: judgedObject(entry),
    kinds: new Set([...(group?.kinds ?? []), entry.kind]),
    ids: [...(group?.ids ?? []), entry.id],
  };
}

/** Group the entries by their object, in the order in which the objects first appear. */
function groupEntries(entries: readonly OpenEntry[]): readonly EntryGroup[] {
  const groups = new Map<string, EntryGroup>();

  for (const entry of entries) {
    const name = groupName(entry);

    groups.set(name, joinGroup(groups.get(name), entry));
  }

  return [...groups.values()];
}

/** Judge what the entries of one group report. */
function judgeGroup(
  session: TriggerSession,
  { apiRoot, repositoryId, object, kinds }: EntryGroup,
): Effect.Effect<readonly TriggerOutcome[], TriggerUnavailable> {
  const repository: RepositoryKey = {
    apiRoot,
    repositoryId,
  };

  if (object === null) {
    return judgeLinkedChanges(session, repository, kinds);
  }

  const target: TriggerObject = {
    ...repository,
    object,
  };

  return evaluateObject(session, target, kinds);
}

/** Detect an outcome that needs a later attempt. */
function isDeferred({ _tag }: TriggerOutcome) {
  return _tag === "defer";
}

/** Judge one group and settle its entries, unless a rule waits for a later attempt. */
const drainGroup = Effect.fn(function* (
  session: TriggerSession,
  inbox: TriggerInbox,
  group: EntryGroup,
) {
  const outcomes = yield* judgeGroup(session, group);

  if (outcomes.some(isDeferred)) {
    return outcomes;
  }

  // The entries are settled last, so that a crash before this point repeats the whole group.
  for (const id of group.ids) {
    yield* inbox.settle(id);
  }

  return outcomes;
});

/** Read the open entries, group them and drain one group after the other. */
const drainGroups = Effect.fn(function* (session: TriggerSession, inbox: TriggerInbox) {
  const entries = yield* inbox.entries;

  /** Drain one group of this inbox. */
  function drainOne(group: EntryGroup) {
    return drainGroup(session, inbox, group);
  }

  const outcomes = yield* Effect.forEach(groupEntries(entries), drainOne);

  return outcomes.flat();
});

/**
 * Judge every open entry of an inbox once. Entries of one object are judged together. An event
 * without an object reaches up to 20 linked changes of its repository.
 * @param session Rules, repositories, host reads, ordinary start and store of one actor.
 * @param inbox Accepted entries and the way to settle them.
 * @returns The outcomes in the order of the entries. One deferred outcome keeps every entry of its
 * group open. A failure of the store or the inbox ends the drain, and a later drain continues it.
 */
export function drainInbox(
  session: TriggerSession,
  inbox: TriggerInbox,
): Effect.Effect<readonly TriggerOutcome[], TriggerUnavailable> {
  return drainGroups(session, inbox);
}
