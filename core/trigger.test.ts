import { Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import {
  type ChangeFacts,
  decideTrigger,
  decodeTriggers,
  type IssueFacts,
  screenRule,
  type TriggerDecision,
  type TriggerObject,
  type TriggerRule,
  Triggers,
  type WorkflowFacts,
} from "./trigger.ts";

/** Supply the account that wrote the sound objects. It is not the first initiator of a rule. */
const author = "1001";

/** Supply the fields that every sound rule shares. */
const common = {
  provider: "github",
  repository: "origin",
  enabled: true,
  initiators: ["2002", author],
};

/** Supply limits within every range. */
const limits = {
  active: 1,
  starts: 2,
  windowSeconds: 3600,
  attempts: 3,
};

/** Supply the workflow that the CI rule names. */
const workflow = ".github/workflows/ci.yml";

/** Supply a sound issue rule. */
const issueRule = {
  ...common,
  id: "issue-start",
  event: "issue",
  taskId: "TASK-one",
  limits,
};

/** Supply a sound change rule. */
const changeRule = {
  ...common,
  id: "change-refresh",
  event: "change",
};

/** Supply a sound push rule. */
const pushRule = {
  ...common,
  id: "push-refresh",
  event: "push",
};

/** Supply a sound CI rule. */
const ciRule = {
  ...common,
  id: "ci-refresh",
  event: "ci",
  workflow,
};

/** Say whether the decoder accepts a list of rules. */
function accepts(input: unknown) {
  return Result.isSuccess(decodeTriggers(input));
}

/** Build a list of change rules with distinct IDs. */
function numberedRules(length: number) {
  /** Give the rule of one position its own ID. */
  function ruleAt(index: number) {
    return {
      ...changeRule,
      id: `change-${index}`,
    };
  }

  return Array.from(Array(length).keys(), ruleAt);
}

/** Build a list of distinct account IDs. */
function accounts(length: number) {
  /** Give one position its own account. */
  function accountAt(index: number) {
    return String(3000 + index);
  }

  return Array.from(Array(length).keys(), accountAt);
}

/** Copy a rule and leave out one of its fields. */
function without(rule: object, field: string) {
  /** Keep every field but the named one. */
  function isKept([name]: [string, unknown]) {
    return name !== field;
  }

  return Object.fromEntries(Object.entries(rule).filter(isKept));
}

test(
  "accept one rule of each event in one list",
  /** The decoder returns every field of every kind of rule. */
  function acceptEveryEvent() {
    const rules = [
      issueRule,
      changeRule,
      pushRule,
      ciRule,
      {
        ...issueRule,
        id: "issue-profile",
        profile: "careful",
      },
    ];

    const decoded = decodeTriggers(rules);

    expect(Result.getOrThrow(decoded)).toEqual(rules);
  },
);

/** Pair a refused list with the same list without its defect. */
type Refusal = {
  /** Name the defect. */
  readonly name: string;

  /** Supply the list without the defect. */
  readonly sound: readonly unknown[];

  /** Supply the list with the defect. */
  readonly defective: readonly unknown[];
};

const refusals: readonly Refusal[] = [
  {
    name: "two rules with one ID",
    sound: [issueRule, changeRule],
    defective: [
      issueRule,
      {
        ...changeRule,
        id: issueRule.id,
      },
    ],
  },
  {
    name: "51 rules",
    sound: numberedRules(50),
    defective: numberedRules(51),
  },
  {
    name: "an unknown field",
    sound: [changeRule],
    defective: [
      {
        ...changeRule,
        command: "start",
      },
    ],
  },
  {
    name: "an address instead of an alias",
    sound: [changeRule],
    defective: [
      {
        ...changeRule,
        repository: "https://github.com/acme/tessera",
      },
    ],
  },
  {
    name: "an empty list of initiators",
    sound: [changeRule],
    defective: [
      {
        ...changeRule,
        initiators: [],
      },
    ],
  },
  {
    name: "51 initiators",
    sound: [
      {
        ...changeRule,
        initiators: accounts(50),
      },
    ],
    defective: [
      {
        ...changeRule,
        initiators: accounts(51),
      },
    ],
  },
  {
    name: "a login name as an initiator",
    sound: [changeRule],
    defective: [
      {
        ...changeRule,
        initiators: ["octocat"],
      },
    ],
  },
  {
    name: "an ID of 65 characters",
    sound: [
      {
        ...changeRule,
        id: "a".repeat(64),
      },
    ],
    defective: [
      {
        ...changeRule,
        id: "a".repeat(65),
      },
    ],
  },
  {
    name: "an ID that starts with a digit",
    sound: [changeRule],
    defective: [
      {
        ...changeRule,
        id: "1-change",
      },
    ],
  },
  {
    name: "an issue rule without limits",
    sound: [issueRule],
    defective: [without(issueRule, "limits")],
  },
  {
    name: "an issue rule without a task",
    sound: [issueRule],
    defective: [without(issueRule, "taskId")],
  },
  {
    name: "a CI rule without a workflow",
    sound: [ciRule],
    defective: [without(ciRule, "workflow")],
  },
  {
    name: "a workflow of whitespace only",
    sound: [ciRule],
    defective: [
      {
        ...ciRule,
        workflow: " \t",
      },
    ],
  },
  {
    name: "a profile of whitespace only",
    sound: [
      {
        ...issueRule,
        profile: "careful",
      },
    ],
    defective: [
      {
        ...issueRule,
        profile: " \t",
      },
    ],
  },
  {
    name: "a change rule with limits",
    sound: [changeRule],
    defective: [
      {
        ...changeRule,
        limits,
      },
    ],
  },
  {
    name: "a push rule with limits",
    sound: [pushRule],
    defective: [
      {
        ...pushRule,
        limits,
      },
    ],
  },
];

test.each(refusals)(
  "refuse $name",
  /** Only the defect makes the decoder refuse the list. */
  function refuseDefect({ sound, defective }) {
    const accepted = {
      sound: accepts(sound),
      defective: accepts(defective),
    };

    expect(accepted).toEqual({
      sound: true,
      defective: false,
    });
  },
);

test(
  "keep the limits of a list in its schema",
  /** The project file uses the schema itself, so the checks cannot live in the decoder only. */
  function checkListSchema() {
    const decodeList = S.decodeUnknownResult(Triggers);

    const results = [
      decodeList([changeRule]),
      decodeList([changeRule, changeRule]),
      decodeList(numberedRules(51)),
    ];

    expect(results.map(Result.isSuccess)).toEqual([true, false, false]);
  },
);

/** Describe the range of one limit of an issue rule. */
type Range = {
  /** Name the limit. */
  readonly limit: string;

  /** Supply the lowest accepted value. */
  readonly minimum: number;

  /** Supply the highest accepted value. */
  readonly maximum: number;
};

const ranges: readonly Range[] = [
  {
    limit: "active",
    minimum: 1,
    maximum: 10,
  },
  {
    limit: "starts",
    minimum: 1,
    maximum: 20,
  },
  {
    limit: "windowSeconds",
    minimum: 60,
    maximum: 86_400,
  },
  {
    limit: "attempts",
    minimum: 1,
    maximum: 5,
  },
];

test.each(ranges)(
  "accept $limit from $minimum to $maximum only",
  /** Both ends pass. The next value beyond each end and a fraction within them are refused. */
  function checkRange({ limit, minimum, maximum }) {
    /** Say whether an issue rule with this value of the limit is accepted. */
    function acceptsValue(value: number) {
      const rule = {
        ...issueRule,
        limits: {
          ...limits,
          [limit]: value,
        },
      };

      return accepts([rule]);
    }

    const accepted = [minimum - 1, minimum, maximum, maximum + 1, minimum + 0.5].map(acceptsValue);

    expect(accepted).toEqual([false, true, true, false, false]);
  },
);

/** Decode one rule, so that a decision receives the form that the product gives it. */
function ruleFrom(input: object): TriggerRule {
  const [rule] = Result.getOrThrow(decodeTriggers([input]));

  if (rule === undefined) {
    throw new Error("The fixture holds no rule.");
  }

  return rule;
}

/** Describe the screen of a rule before any read of the host. */
type Screen = {
  /** Name the case. */
  readonly name: string;

  /** Say whether the rule is enabled. */
  readonly enabled: boolean;

  /** Say whether the reader of the provider is proven. */
  readonly reader: Parameters<typeof screenRule>[1];

  /** Supply the reason against the rule, or null. */
  readonly expected: ReturnType<typeof screenRule>;
};

const screens: readonly Screen[] = [
  {
    name: "a sound rule",
    enabled: true,
    reader: "proven",
    expected: null,
  },
  {
    name: "a disabled rule",
    enabled: false,
    reader: "proven",
    expected: "disabled",
  },
  {
    name: "an unproven reader",
    enabled: true,
    reader: "unproven",
    expected: "unproven-reader",
  },
  {
    name: "a disabled rule with an unproven reader",
    enabled: false,
    reader: "unproven",
    expected: "disabled",
  },
];

test.each(screens)(
  "screen $name equally for both providers",
  /** Every event of both providers gets the same answer. */
  function screenBothProviders({ enabled, reader, expected }) {
    /** Screen every kind of rule of one provider. */
    function screenProvider(provider: string) {
      /** Screen one kind of rule. */
      function screen(rule: object) {
        return screenRule(
          ruleFrom({
            ...rule,
            provider,
            enabled,
          }),
          reader,
        );
      }

      return [issueRule, changeRule, pushRule, ciRule].map(screen);
    }

    /** Expect one answer for every event of both providers. */
    function expectSame() {
      return expected;
    }

    const answers = ["github", "gitlab"].flatMap(screenProvider);

    expect(answers).toEqual(answers.map(expectSame));
  },
);

/** Supply the number of the configured repository. */
const repositoryId = "42";

/** Supply the present head of the change. */
const head = "a".repeat(40);

/** Supply a head that the change had before. */
const earlierHead = "b".repeat(40);

const issueObject: TriggerObject = {
  apiRoot: "https://api.github.com",
  repositoryId,
  object: "issue/7",
};

const changeObject: TriggerObject = {
  ...issueObject,
  object: "change/7",
};

/** Supply a completed first attempt at the present head. */
const completedAttempt: WorkflowFacts = {
  workflow,
  runId: "5001",
  sha: head,
  attempt: 1,
  progress: "completed",
  conclusion: "failure",
};

/** Supply a running second attempt of the same run. */
const runningAttempt: WorkflowFacts = {
  ...completedAttempt,
  attempt: 2,
  progress: "running",
  conclusion: null,
};

/** Supply another run of the same workflow at the present head. */
const queuedRun: WorkflowFacts = {
  ...completedAttempt,
  runId: "5002",
  progress: "queued",
  conclusion: null,
};

/** Supply a run of a workflow that no rule names. */
const otherWorkflowRun: WorkflowFacts = {
  ...completedAttempt,
  workflow: ".github/workflows/docs.yml",
  runId: "5003",
};

/** Supply a run of the named workflow at an earlier head. */
const earlierHeadRun: WorkflowFacts = {
  ...completedAttempt,
  runId: "4999",
  sha: earlierHead,
};

const issueFacts: IssueFacts = {
  _tag: "issue",
  repositoryId,
  number: 7,
  authorId: author,
  state: "open",
  own: false,
};

const changeFacts: ChangeFacts = {
  _tag: "change",
  repositoryId,
  number: 7,
  authorId: author,
  state: "open",
  head,
  sourceRepositoryId: repositoryId,
  runs: [completedAttempt, runningAttempt, queuedRun, otherWorkflowRun, earlierHeadRun],
};

/** Receive everything that a decision is made from. */
type Call = Parameters<typeof decideTrigger>[0];

/** Receive the decisions that need no reason. */
type StartOrRefresh = {
  /** Say that the decision starts or refreshes a run. */
  readonly _tag: "start" | "refresh";
};

/** Receive why a decision ignores an object. */
type Reason = Exclude<TriggerDecision, StartOrRefresh>["reason"];

/** Build a sound call of the issue rule. No run is linked to an issue that starts one. */
function issueCall(): Call {
  return {
    rule: ruleFrom(issueRule),
    object: issueObject,
    facts: issueFacts,
    linkedRunIds: [],
  };
}

/** Build a sound call of a rule that refreshes the runs of a change. */
function refreshCall(rule: object): Call {
  return {
    rule: ruleFrom(rule),
    object: changeObject,
    facts: changeFacts,
    linkedRunIds: ["RUN-one", "RUN-two"],
  };
}

/** Build a sound call of the change rule. */
function changeCall() {
  return refreshCall(changeRule);
}

/** Build a sound call of the push rule. */
function pushCall() {
  return refreshCall(pushRule);
}

/** Build a sound call of the CI rule. */
function ciCall() {
  return refreshCall(ciRule);
}

const start: TriggerDecision = {
  _tag: "start",
};

/** Expect both linked runs to receive these workflow runs as evidence. */
function refresh(runs: readonly WorkflowFacts[]): TriggerDecision {
  return {
    _tag: "refresh",
    runIds: ["RUN-one", "RUN-two"],
    evidence: {
      head,
      state: "open",
      runs,
    },
  };
}

/** Expect the refresh of a change or push rule, which carries no workflow run. */
const changeRefresh = refresh([]);

/** Expect the refresh of the CI rule, ordered by run ID and attempt. */
const ciRefresh = refresh([completedAttempt, runningAttempt, queuedRun]);

/** Expect a decision to ignore the object. */
function ignored(reason: Reason): TriggerDecision {
  return {
    _tag: "ignore",
    reason,
  };
}

test(
  "start a run for a sound issue, whether or not runs are linked",
  /** An issue rule never refreshes. */
  function startForIssue() {
    const unlinked = issueCall();

    const linked: Call = {
      ...unlinked,
      linkedRunIds: ["RUN-one"],
    };

    const decisions = [unlinked, linked].map(decideTrigger);

    expect(decisions).toEqual([start, start]);
  },
);

/** Pair a rule of a change with the decision for its sound facts. */
type Refreshing = {
  /** Name the event of the rule. */
  readonly event: string;

  /** Build the sound call. */
  readonly call: () => Call;

  /** Supply the decision for the sound call. */
  readonly expected: TriggerDecision;
};

const refreshing: readonly Refreshing[] = [
  {
    event: "change",
    call: changeCall,
    expected: changeRefresh,
  },
  {
    event: "push",
    call: pushCall,
    expected: changeRefresh,
  },
  {
    event: "ci",
    call: ciCall,
    expected: ciRefresh,
  },
];

test.each(refreshing)(
  "refresh and never start for a $event rule",
  /** Without a link, or with the facts of an issue, the rule still starts nothing. */
  function neverStart({ call, expected }) {
    const sound = call();

    const unlinked: Call = {
      ...sound,
      linkedRunIds: [],
    };

    const issue: Call = {
      ...sound,
      object: issueObject,
      facts: issueFacts,
    };

    const decisions = [sound, unlinked, issue].map(decideTrigger);

    expect(decisions).toEqual([expected, ignored("unlinked"), ignored("repository")]);
  },
);

test(
  "give one decision for every order of the workflow runs",
  /** Only the named workflow at the present head is evidence, ordered by run ID and attempt. */
  function orderEvidence() {
    const orders = [
      [completedAttempt, runningAttempt, queuedRun, otherWorkflowRun, earlierHeadRun],
      [earlierHeadRun, otherWorkflowRun, queuedRun, runningAttempt, completedAttempt],
      [queuedRun, earlierHeadRun, completedAttempt, otherWorkflowRun, runningAttempt],
    ];

    /** Decide the CI rule with the runs in one order. */
    function decideWith(runs: readonly WorkflowFacts[]) {
      return decideTrigger({
        ...ciCall(),
        facts: {
          ...changeFacts,
          runs,
        },
      });
    }

    const decisions = orders.map(decideWith);

    expect(decisions).toEqual([ciRefresh, ciRefresh, ciRefresh]);
  },
);

/** Build an attempt of the sound run under another run ID or number. */
function attemptOf(runId: string, attempt = 1): WorkflowFacts {
  return {
    ...completedAttempt,
    runId,
    attempt,
  };
}

test(
  "order run IDs and attempts by their value",
  /** A text order or a rounded number would misplace these, whatever the order of the host is. */
  function orderByValue() {
    const ordered = [
      attemptOf("9", 2),
      attemptOf("9", 10),
      attemptOf("10"),
      attemptOf("9007199254740992"),
      attemptOf("9007199254740993"),
    ];

    /** Decide the CI rule with the runs in one order. */
    function decideWith(runs: readonly WorkflowFacts[]) {
      return decideTrigger({
        ...ciCall(),
        facts: {
          ...changeFacts,
          runs,
        },
      });
    }

    const decisions = [ordered, ordered.toReversed()].map(decideWith);

    expect(decisions).toEqual([refresh(ordered), refresh(ordered)]);
  },
);

test(
  "count a running attempt as evidence",
  /** A workflow does not have to be completed to refresh a run. */
  function countRunningAttempt() {
    const call: Call = {
      ...ciCall(),
      facts: {
        ...changeFacts,
        runs: [runningAttempt],
      },
    };

    const decision = decideTrigger(call);

    expect(decision).toEqual(refresh([runningAttempt]));
  },
);

test(
  "match the pipeline source of GitLab as the workflow",
  /** The decision treats the workflow of both providers as one name. */
  function matchPipelineSource() {
    const pipeline: WorkflowFacts = {
      ...completedAttempt,
      workflow: "merge_request_event",
    };

    const call: Call = {
      ...refreshCall({
        ...ciRule,
        provider: "gitlab",
        workflow: "merge_request_event",
      }),
      facts: {
        ...changeFacts,
        runs: [completedAttempt, pipeline],
      },
    };

    const decision = decideTrigger(call);

    expect(decision).toEqual(refresh([pipeline]));
  },
);

/** Turn a sound call into a call with one defect. */
type Damage = (call: Call) => Call;

/** Change the facts of a call about an issue. */
function withIssue(call: Call, changes: Partial<IssueFacts>): Call {
  if (call.facts._tag !== "issue") {
    throw new Error("The case needs the facts of an issue.");
  }

  return {
    ...call,
    facts: {
      ...call.facts,
      ...changes,
    },
  };
}

/** Change the facts of a call about a change. */
function withChange(call: Call, changes: Partial<ChangeFacts>): Call {
  if (call.facts._tag !== "change") {
    throw new Error("The case needs the facts of a change.");
  }

  return {
    ...call,
    facts: {
      ...call.facts,
      ...changes,
    },
  };
}

/** Report the facts of another repository. */
function elsewhere(call: Call): Call {
  return {
    ...call,
    facts: {
      ...call.facts,
      repositoryId: "43",
    },
  };
}

/** Report an issue to a rule of a change. */
function asIssue(call: Call): Call {
  return {
    ...call,
    facts: issueFacts,
  };
}

/** Report a change to a rule of an issue. */
function asChange(call: Call): Call {
  return {
    ...call,
    facts: changeFacts,
  };
}

/** Mark the issue as written by Tessera itself. */
function markedOwn(call: Call) {
  return withIssue(call, {
    own: true,
  });
}

/** Name an author whom the rule does not list. */
function byStranger(call: Call): Call {
  return {
    ...call,
    facts: {
      ...call.facts,
      authorId: "9999",
    },
  };
}

/** Remove the author. */
function byNobody(call: Call): Call {
  return {
    ...call,
    facts: {
      ...call.facts,
      authorId: null,
    },
  };
}

/** Close the object. */
function closed(call: Call): Call {
  return {
    ...call,
    facts: {
      ...call.facts,
      state: "closed",
    },
  };
}

/** Merge the change. */
function merged(call: Call) {
  return withChange(call, {
    state: "merged",
  });
}

/** Take the commits from another repository. */
function fromFork(call: Call) {
  return withChange(call, {
    sourceRepositoryId: "43",
  });
}

/** Remove the source repository, as after the deletion of a fork. */
function withoutSource(call: Call) {
  return withChange(call, {
    sourceRepositoryId: null,
  });
}

/** Keep only the runs of another workflow. */
function withoutWorkflowRun(call: Call) {
  return withChange(call, {
    runs: [otherWorkflowRun],
  });
}

/** Keep the named workflow at an earlier head only. */
function atEarlierHeadOnly(call: Call) {
  return withChange(call, {
    runs: [earlierHeadRun, otherWorkflowRun],
  });
}

/** Remove every linked run. */
function withoutLinks(call: Call): Call {
  return {
    ...call,
    linkedRunIds: [],
  };
}

/** Pair one defect with its reason and with the sound call beside it. */
type Ignored = {
  /** Name the defect. */
  readonly name: string;

  /** Build the sound call. */
  readonly call: () => Call;

  /** Supply the decision for the sound call. */
  readonly sound: TriggerDecision;

  /** Add the defect. */
  readonly damage: Damage;

  /** Supply the reason against the defective call. */
  readonly reason: Reason;
};

/** Supply the sound call of the issue rule with its decision. */
const issueCase = {
  call: issueCall,
  sound: start,
};

/** Supply the sound call of the change rule with its decision. */
const changeCase = {
  call: changeCall,
  sound: changeRefresh,
};

/** Supply the sound call of the push rule with its decision. */
const pushCase = {
  call: pushCall,
  sound: changeRefresh,
};

/** Supply the sound call of the CI rule with its decision. */
const ciCase = {
  call: ciCall,
  sound: ciRefresh,
};

const ignoredCases: readonly Ignored[] = [
  {
    name: "an issue of another repository",
    ...issueCase,
    damage: elsewhere,
    reason: "repository",
  },
  {
    name: "a change of another repository",
    ...changeCase,
    damage: elsewhere,
    reason: "repository",
  },
  {
    name: "a change for an issue rule",
    ...issueCase,
    damage: asChange,
    reason: "repository",
  },
  {
    name: "an issue for a change rule",
    ...changeCase,
    damage: asIssue,
    reason: "repository",
  },
  {
    name: "an issue that Tessera wrote",
    ...issueCase,
    damage: markedOwn,
    reason: "own",
  },
  {
    name: "an issue of another author",
    ...issueCase,
    damage: byStranger,
    reason: "actor",
  },
  {
    name: "a change of another author",
    ...changeCase,
    damage: byStranger,
    reason: "actor",
  },
  {
    name: "a push to a change of another author",
    ...pushCase,
    damage: byStranger,
    reason: "actor",
  },
  {
    name: "an issue without an author",
    ...issueCase,
    damage: byNobody,
    reason: "actor",
  },
  {
    name: "a change without an author",
    ...changeCase,
    damage: byNobody,
    reason: "actor",
  },
  {
    name: "a closed issue",
    ...issueCase,
    damage: closed,
    reason: "closed",
  },
  {
    name: "a closed change",
    ...changeCase,
    damage: closed,
    reason: "closed",
  },
  {
    name: "a merged change",
    ...changeCase,
    damage: merged,
    reason: "closed",
  },
  {
    name: "a change from a fork",
    ...changeCase,
    damage: fromFork,
    reason: "untrusted-fork",
  },
  {
    name: "a push from a fork",
    ...pushCase,
    damage: fromFork,
    reason: "untrusted-fork",
  },
  {
    name: "a CI event of a fork",
    ...ciCase,
    damage: fromFork,
    reason: "untrusted-fork",
  },
  {
    name: "a change without a source",
    ...changeCase,
    damage: withoutSource,
    reason: "untrusted-fork",
  },
  {
    name: "no run of the workflow",
    ...ciCase,
    damage: withoutWorkflowRun,
    reason: "workflow",
  },
  {
    name: "a run of the workflow at another head only",
    ...ciCase,
    damage: atEarlierHeadOnly,
    reason: "workflow",
  },
  {
    name: "a change without a linked run",
    ...changeCase,
    damage: withoutLinks,
    reason: "unlinked",
  },
  {
    name: "a push without a linked run",
    ...pushCase,
    damage: withoutLinks,
    reason: "unlinked",
  },
  {
    name: "a CI event without a linked run",
    ...ciCase,
    damage: withoutLinks,
    reason: "unlinked",
  },
];

test.each(ignoredCases)(
  "ignore $name",
  /** Only the defect turns a start or a refresh into this reason. */
  function ignoreDefect({ call, sound, damage, reason }) {
    const soundCall = call();

    const decisions = [soundCall, damage(soundCall)].map(decideTrigger);

    expect(decisions).toEqual([sound, ignored(reason)]);
  },
);

/** Pair two neighbours in the order of the checks. */
type Order = {
  /** Build the sound call. */
  readonly call: () => Call;

  /** Supply the reason that wins. */
  readonly earlier: Reason;

  /** Add the defect of the earlier check. */
  readonly damageEarlier: Damage;

  /** Supply the reason that loses. */
  readonly later: Reason;

  /** Add the defect of the later check. */
  readonly damageLater: Damage;
};

const orderCases: readonly Order[] = [
  {
    call: issueCall,
    earlier: "repository",
    damageEarlier: elsewhere,
    later: "own",
    damageLater: markedOwn,
  },
  {
    call: changeCall,
    earlier: "repository",
    damageEarlier: elsewhere,
    later: "actor",
    damageLater: byStranger,
  },
  {
    call: issueCall,
    earlier: "own",
    damageEarlier: markedOwn,
    later: "actor",
    damageLater: byStranger,
  },
  {
    call: issueCall,
    earlier: "actor",
    damageEarlier: byStranger,
    later: "closed",
    damageLater: closed,
  },
  {
    call: changeCall,
    earlier: "actor",
    damageEarlier: byStranger,
    later: "closed",
    damageLater: closed,
  },
  {
    call: changeCall,
    earlier: "closed",
    damageEarlier: closed,
    later: "untrusted-fork",
    damageLater: fromFork,
  },
  {
    call: ciCall,
    earlier: "untrusted-fork",
    damageEarlier: fromFork,
    later: "workflow",
    damageLater: withoutWorkflowRun,
  },
  {
    call: changeCall,
    earlier: "untrusted-fork",
    damageEarlier: fromFork,
    later: "unlinked",
    damageLater: withoutLinks,
  },
  {
    call: ciCall,
    earlier: "workflow",
    damageEarlier: withoutWorkflowRun,
    later: "unlinked",
    damageLater: withoutLinks,
  },
];

test.each(orderCases)(
  "name $earlier before $later",
  /** Each defect has its own reason, and both together give the earlier one. */
  function keepOrder({ call, earlier, damageEarlier, later, damageLater }) {
    const sound = call();

    const calls = [damageEarlier(sound), damageLater(sound), damageLater(damageEarlier(sound))];

    const decisions = calls.map(decideTrigger);

    expect(decisions).toEqual([ignored(earlier), ignored(later), ignored(earlier)]);
  },
);

/** Supply a text that asks for a start. */
const commandText = "/tessera start";

test(
  "keep every text of a host out of the decision",
  /** The types of the facts have no field that could carry a command. */
  function keepTextOut() {
    const titledIssue: IssueFacts = {
      ...issueFacts,
      // @ts-expect-error The facts of an issue have no title.
      title: commandText,
    };

    const describedIssue: IssueFacts = {
      ...issueFacts,
      // @ts-expect-error The facts of an issue have no body.
      body: commandText,
    };

    const commentedIssue: IssueFacts = {
      ...issueFacts,
      // @ts-expect-error The facts of an issue have no comment.
      comment: commandText,
    };

    const titledChange: ChangeFacts = {
      ...changeFacts,
      // @ts-expect-error The facts of a change have no title.
      title: commandText,
    };

    const describedChange: ChangeFacts = {
      ...changeFacts,
      // @ts-expect-error The facts of a change have no body.
      body: commandText,
    };

    const commentedChange: ChangeFacts = {
      ...changeFacts,
      // @ts-expect-error The facts of a change have no comment.
      comment: commandText,
    };

    /** Decide the issue rule for an allowed author and for a stranger with the same text. */
    function decideIssue(facts: IssueFacts) {
      const call: Call = {
        ...issueCall(),
        facts,
      };

      return [call, byStranger(call)].map(decideTrigger);
    }

    /** Decide the change rule for an allowed author and for a stranger with the same text. */
    function decideChange(facts: ChangeFacts) {
      const call: Call = {
        ...changeCall(),
        facts,
      };

      return [call, byStranger(call)].map(decideTrigger);
    }

    const issueDecisions = [titledIssue, describedIssue, commentedIssue].map(decideIssue);

    const changeDecisions = [titledChange, describedChange, commentedChange].map(decideChange);

    const startOrActor = [start, ignored("actor")];

    const refreshOrActor = [changeRefresh, ignored("actor")];

    expect(issueDecisions).toEqual([startOrActor, startOrActor, startOrActor]);

    expect(changeDecisions).toEqual([refreshOrActor, refreshOrActor, refreshOrActor]);
  },
);
