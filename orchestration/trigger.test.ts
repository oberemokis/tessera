import { it } from "@effect/vitest";
import { Effect, Exit, Result } from "effect";
import { describe, expect, expectTypeOf, test } from "vitest";
import { jsonDigest } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import type { EventKind } from "../policies/subscription.ts";
import {
  decodeTriggers,
  type ChangeFacts,
  type IssueFacts,
  type TriggerObject,
  type TriggerRule,
  type WorkflowFacts,
} from "../core/trigger.ts";
import { RepositoryFailure } from "../runtime/repository-host.ts";
import type { ObjectFacts } from "../runtime/trigger-facts.ts";
import {
  drainInbox,
  evaluateObject,
  ruleDigest,
  TriggerUnavailable,
  triggerKey,
  type StartCommand,
  type TriggerInbox,
  type TriggerSession,
  type TriggerStore,
} from "./trigger.ts";

/** Receive the rule and object of one claim. */
type ObjectKey = Parameters<TriggerStore["claimStart"]>[0];

/** Receive a start that the flow wants to claim. */
type NewClaim = Parameters<TriggerStore["claimStart"]>[1];

/** Receive the answer of the store to a claim. */
type StartAnswer = Effect.Success<ReturnType<TriggerStore["claimStart"]>>;

/** Receive a stored claim. */
type Claim = Extract<
  StartAnswer,
  {
    /** Only two answers carry a claim. */
    readonly claim: unknown;
  }
>["claim"];

/** Receive one decision for the log. */
type NewDecision = Parameters<TriggerStore["recordDecision"]>[0];

/** Receive one configured repository. */
type Site = TriggerSession["sites"][number];

/** Receive one accepted entry of the inbox. */
type OpenEntry = Effect.Success<TriggerInbox["entries"]>[number];

/** Receive a refusal of a read of the host. */
type Refusal = Effect.Error<ReturnType<TriggerSession["readFacts"]>>;

/** Name the steps at which a test can cut the flow. */
type Step =
  /** The claim of a start. */
  | "claimStart"
  /** The submission of the command. */
  | "submit"
  /** The end of a claim. */
  | "settleClaim"
  /** The row of a decision. */
  | "recordDecision"
  /** The settling of an inbox entry. */
  | "settle";

/** Cut the flow once, before or directly after one named call. */
type Fault = {
  /** Name the call. */
  readonly step: Step;

  /** Say whether the call takes effect before the failure. */
  readonly when:
    /** The call has no effect. */
    | "before"
    /** The call has its effect, and its answer is lost. */
    | "after";
};

/** Supply the project of the session. */
const projectId = "PROJECT-one";

/** Supply the actor of the session. */
const actorId = "ACTOR-bot";

/** Supply the account that writes the sound objects. */
const author = "1001";

/** Supply the repository of the first site. */
const site: Site = {
  alias: "origin",
  provider: "github",
  apiRoot: "https://api.github.com",
  repositoryId: "42",
  reader: "proven",
};

/** Name the workflow of the CI rule. */
const workflow = ".github/workflows/ci.yml";

/** Supply the head commit of the sound change. */
const head = "a".repeat(40);

/** Supply the fields that every sound rule shares. */
const common = {
  provider: "github",
  repository: "origin",
  enabled: true,
  initiators: [author],
};

/** Decode one rule, so that the flow receives the branded and ordered form. */
function ruleFrom(input: object): TriggerRule {
  const [rule] = Result.getOrThrow(decodeTriggers([input]));

  if (rule === undefined) {
    throw Error("The decoder returned no rule.");
  }

  return rule;
}

/** Supply the source of the sound issue rule. */
const issueSource = {
  ...common,
  id: "issue-start",
  event: "issue",
  taskId: "TASK-one",
  limits: {
    active: 2,
    starts: 5,
    windowSeconds: 3600,
    attempts: 3,
  },
};

/** Start a run for an issue. */
const issueRule = ruleFrom(issueSource);

/** Refresh after an update of a change. */
const changeRule = ruleFrom({
  ...common,
  id: "change-refresh",
  event: "change",
});

/** Refresh after a push. */
const pushRule = ruleFrom({
  ...common,
  id: "push-refresh",
  event: "push",
});

/** Refresh after progress of the workflow. */
const ciRule = ruleFrom({
  ...common,
  id: "ci-refresh",
  event: "ci",
  workflow,
});

/** Name an object of the first site. */
function objectAt(object: string, at: Site = site): TriggerObject {
  return {
    apiRoot: at.apiRoot,
    repositoryId: at.repositoryId,
    object,
  };
}

/** Name the kinds that one evaluation asks. */
function kinds(...names: readonly EventKind[]): ReadonlySet<EventKind> {
  return new Set(names);
}

/** Build the facts of a sound issue. */
function issueFacts(change: Partial<IssueFacts> = {}): IssueFacts {
  return {
    _tag: "issue",
    repositoryId: site.repositoryId,
    number: 7,
    authorId: author,
    state: "open",
    own: false,
    ...change,
  };
}

/** Build the facts of a sound change. */
function changeFacts(change: Partial<ChangeFacts> = {}): ChangeFacts {
  return {
    _tag: "change",
    repositoryId: site.repositoryId,
    number: 7,
    authorId: author,
    state: "open",
    head,
    sourceRepositoryId: site.repositoryId,
    runs: [],
    ...change,
  };
}

/** Build one completed attempt of the workflow at the sound head. */
function workflowRun(runId: string): WorkflowFacts {
  return {
    workflow,
    runId,
    sha: head,
    attempt: 1,
    progress: "completed",
    conclusion: "success",
  };
}

/** Name the stored claim of a rule and object. */
function claimName({ projectId: project, ruleId, apiRoot, repositoryId, object }: ObjectKey) {
  return JSON.stringify([project, ruleId, apiRoot, repositoryId, object]);
}

/** Receive one logged call with its arguments. */
type Call = readonly [name: string, ...args: unknown[]];

/** Receive the last evidence of one rule and run. */
type Row = Parameters<TriggerStore["recordEvidence"]>[1];

/** Hold everything that the store, the host and the inbox of one test know. */
type World = {
  /** Log every call in its order. */
  readonly calls: Call[];

  /** Hold one claim for each rule and object. */
  readonly claims: Map<
    string,
    {
      /** Identify the rule and object. */
      readonly key: ObjectKey;

      /** Hold the stored claim. */
      readonly claim: Claim;
    }
  >;

  /** List the runs that exist. */
  readonly runs: Set<string>;

  /** Hold the first command of each request, as a receipt. */
  readonly receipts: Map<string, StartCommand>;

  /** Hold the saved evidence. */
  readonly evidence: Map<string, Row>;

  /** Hold the decision rows. */
  readonly decisions: NewDecision[];

  /** Answer each read of the host, by alias and object. */
  readonly facts: Map<string, Effect.Effect<ObjectFacts, Refusal>>;

  /** Link runs to a change, by repository and number. */
  readonly links: Map<string, readonly string[]>;

  /** List the linked changes of a repository in the order of their wait. */
  readonly changes: Map<string, readonly number[]>;

  /** List the faults that have not happened yet. */
  readonly faults: Fault[];

  /** Supply the active rules. */
  rules: readonly TriggerRule[];

  /** Supply the configured repositories. */
  sites: readonly Site[];

  /** Answer the next submissions with this result. */
  submitResult: Effect.Success<ReturnType<TriggerSession["submit"]>>;

  /** Count the reads of the host. */
  reads: number;

  /** List the open entries of the inbox. */
  open: readonly OpenEntry[];
};

/** Build an empty world with one site. */
function makeWorld(...rules: readonly TriggerRule[]): World {
  return {
    calls: [],
    claims: new Map(),
    runs: new Set(),
    receipts: new Map(),
    evidence: new Map(),
    decisions: [],
    facts: new Map([["origin issue/7", Effect.succeed(issueFacts())]]),
    links: new Map(),
    changes: new Map(),
    faults: [],
    rules,
    sites: [site],
    submitResult: "started",
    reads: 0,
    open: [],
  };
}

/** Take the pending fault of a step, so that it happens once. */
function takeFault(world: World, step: Step | undefined) {
  /** Match the fault of this step. */
  function isOfStep(fault: Fault) {
    return fault.step === step;
  }

  const index = world.faults.findIndex(isOfStep);

  return index < 0 ? undefined : world.faults.splice(index, 1)[0];
}

/** Log one call of the store or the inbox, apply its effect and inject its fault. */
function logged<A>(
  world: World,
  call: Call,
  act: () => A,
  step?: Step,
): Effect.Effect<A, TriggerUnavailable> {
  /** Run the call at the time of its execution. */
  function run(): Effect.Effect<A, TriggerUnavailable> {
    world.calls.push(call);

    const fault = takeFault(world, step);

    if (fault?.when === "before") {
      return Effect.fail(new TriggerUnavailable());
    }

    const answer = act();

    return fault ? Effect.fail(new TriggerUnavailable()) : Effect.succeed(answer);
  }

  return Effect.suspend(run);
}

/** Save a claim under its key. */
function putClaim(world: World, key: ObjectKey, claim: Claim) {
  world.claims.set(claimName(key), {
    key,
    claim,
  });
}

/** Hold one claim with its key. */
type HeldClaim = {
  /** Supply the rule and object. */
  readonly key: ObjectKey;

  /** Supply the claim. */
  readonly claim: Claim;
};

/** Detect a rule without a free place, as section 6 counts it without a clock. */
function isAtLimit(world: World, { ruleId }: ObjectKey, { limits }: NewClaim) {
  /** Match a claim of the rule that still counts. */
  function counts({ key, claim }: HeldClaim) {
    return key.ruleId === ruleId && claim.state !== "cancelled";
  }

  const counted = [...world.claims.values()].filter(counts);

  // No run of these tests finishes, so every counted claim is also active.
  return counted.length >= limits.starts || counted.length >= limits.active;
}

/** Claim a start by the four steps of section 6. */
function claimIn(world: World, key: ObjectKey, wanted: NewClaim): StartAnswer {
  const stored = world.claims.get(claimName(key))?.claim;

  const isSubmitted = stored !== undefined && world.runs.has(stored.runId);

  if (isSubmitted) {
    const claim: Claim = {
      ...stored,
      state: "started",
    };

    putClaim(world, key, claim);

    return {
      _tag: "existing",
      claim,
    };
  }

  const isHeld = stored !== undefined && stored.state !== "cancelled";

  if (isHeld) {
    return repeatIn(world, key, stored, wanted);
  }

  if (isAtLimit(world, key, wanted)) {
    return {
      _tag: "limit",
    };
  }

  const { limits: _limits, ...fields } = wanted;

  const claim: Claim = {
    ...fields,
    state: "pending",
    attempts: 1,
  };

  putClaim(world, key, claim);

  return {
    _tag: "claimed",
    claim,
  };
}

/** Answer a claim for an object that another, still valid claim holds. */
function repeatIn(
  world: World,
  key: ObjectKey,
  stored: Claim,
  { actorId: wantedActor, ruleDigest: wantedDigest, limits }: NewClaim,
): StartAnswer {
  const isSameStart = stored.actorId === wantedActor && stored.ruleDigest === wantedDigest;

  const isRepeat = stored.state === "pending" && isSameStart;

  if (!isRepeat) {
    return {
      _tag: "existing",
      claim: stored,
    };
  }

  if (stored.attempts >= limits.attempts) {
    return {
      _tag: "attempts",
    };
  }

  const claim: Claim = {
    ...stored,
    attempts: stored.attempts + 1,
  };

  putClaim(world, key, claim);

  return {
    _tag: "claimed",
    claim,
  };
}

/** Settle a claim by looking for its run. */
function settleIn(world: World, key: ObjectKey) {
  const stored = world.claims.get(claimName(key))?.claim;

  if (!stored) {
    return null;
  }

  const found = world.runs.has(stored.runId) ? "started" : "cancelled";

  const state = stored.state === "pending" ? found : stored.state;

  putClaim(world, key, {
    ...stored,
    state,
  });

  return state;
}

/** Save evidence unless a later read saved it already. */
function evidenceIn(world: World, name: string, row: Row) {
  const stored = world.evidence.get(name);

  const isLate = stored !== undefined && row.sequence <= stored.sequence;

  if (isLate) {
    return "late";
  }

  world.evidence.set(name, row);

  return stored?.digest === row.digest ? "same" : "recorded";
}

/** Build the store of one world. */
function storeOf(world: World): TriggerStore {
  return {
    claimStart:
      /** Claim a start. */
      function claimStart(key, claim) {
        /** Apply the claim. */
        function act() {
          return claimIn(world, key, claim);
        }

        return logged(world, ["claimStart", key, claim], act, "claimStart");
      },
    settleClaim:
      /** Settle a claim. */
      function settleClaim(key) {
        /** Apply the settlement. */
        function act() {
          return settleIn(world, key);
        }

        return logged(world, ["settleClaim", key], act, "settleClaim");
      },
    nextRead:
      /** Number a read. */
      function nextRead() {
        /** Count the read. */
        function act() {
          world.reads += 1;

          return world.reads;
        }

        return logged(world, ["nextRead"], act);
      },
    recordEvidence:
      /** Save evidence. */
      function recordEvidence(key, row) {
        /** Apply the write. */
        function act() {
          return evidenceIn(world, `${claimName(key)} ${key.runId}`, row);
        }

        return logged(world, ["recordEvidence", key, row], act);
      },
    linkedRuns:
      /** Find the runs of a change. */
      function linkedRuns(project, change) {
        /** Look up the links. */
        function act() {
          const name = `${change.apiRoot} ${change.repositoryId} ${change.number}`;

          return world.links.get(name) ?? [];
        }

        return logged(world, ["linkedRuns", project, change], act);
      },
    linkedChanges:
      /** Find the linked changes of a repository. */
      function linkedChanges(project, repository, count) {
        /** Cut the list of the test. */
        function act() {
          const name = `${repository.apiRoot} ${repository.repositoryId}`;

          return world.changes.get(name)?.slice(0, count) ?? [];
        }

        return logged(world, ["linkedChanges", project, repository, count], act);
      },
    recordDecision:
      /** Save a decision. */
      function recordDecision(decision) {
        /** Add the row. */
        function act() {
          world.decisions.push(decision);
        }

        return logged(world, ["recordDecision", decision], act, "recordDecision");
      },
    readEvidence:
      /** Show that the flow reads no evidence. */
      function readEvidence() {
        /** Answer without rows. */
        function act() {
          return [];
        }

        return logged(world, ["readEvidence"], act);
      },
    readDecisions:
      /** Show that the flow reads no decisions. */
      function readDecisions() {
        /** Answer without rows. */
        function act() {
          return [];
        }

        return logged(world, ["readDecisions"], act);
      },
    runExecutions:
      /** Show that the flow reads no executions. */
      function runExecutions() {
        /** Answer without rows. */
        function act() {
          return [];
        }

        return logged(world, ["runExecutions"], act);
      },
  };
}

/** Submit a command as the ordinary start does. One request has one receipt and one run. */
function submitIn(world: World, command: StartCommand) {
  /** Create the run, or crash as a process does around its submission. */
  function run(): ReturnType<TriggerSession["submit"]> {
    world.calls.push(["submit", command]);

    const fault = takeFault(world, "submit");

    const crash = Effect.die(Error("The process stopped."));

    if (fault?.when === "before") {
      return crash;
    }

    if (world.submitResult === "started") {
      const { requestId = "", runId = "" } = command;

      world.receipts.set(requestId, world.receipts.get(requestId) ?? command);
      world.runs.add(runId);
    }

    return fault ? crash : Effect.succeed(world.submitResult);
  }

  return Effect.suspend(run);
}

/** Build the session of one world. */
function sessionOf(world: World): TriggerSession {
  /** Read the rules that are active now. */
  function currentRules() {
    return world.rules;
  }

  return {
    projectId,
    actorId,
    rules: Effect.sync(currentRules),
    sites: world.sites,
    readFacts:
      /** Answer from the map of the host. */
      function readFacts(request) {
        /** Log the read and look up its answer. */
        function run(): ReturnType<TriggerSession["readFacts"]> {
          world.calls.push(["readFacts", request]);

          const name = `${request.alias} ${request.object}`;

          return world.facts.get(name) ?? Effect.die(Error(`No facts for ${name}.`));
        }

        return Effect.suspend(run);
      },
    submit:
      /** Submit a command. */
      function submit(command) {
        return submitIn(world, command);
      },
    store: storeOf(world),
  };
}

/** Build the inbox of one world. */
function inboxOf(world: World): TriggerInbox {
  /** Read the entries that are open now. */
  function openEntries() {
    return world.open;
  }

  return {
    entries: Effect.sync(openEntries),
    settle:
      /** Close one entry. */
      function settle(id) {
        /** Remove the entry. */
        function act() {
          /** Keep every other entry. */
          function isOther(open: OpenEntry) {
            return open.id !== id;
          }

          world.open = world.open.filter(isOther);
        }

        return logged(world, ["settle", id], act, "settle");
      },
  };
}

/** Run one evaluation in a world. */
function evaluate(world: World, object: string, kind: EventKind, at: Site = site) {
  return evaluateObject(sessionOf(world), objectAt(object, at), kinds(kind));
}

/** Drain the inbox of a world. */
function drain(world: World) {
  return drainInbox(sessionOf(world), inboxOf(world));
}

/** Build an accepted entry of the first site. */
function entry(id: string, object: string | null, kind: EventKind = "issue"): OpenEntry {
  return {
    id,
    kind,
    apiRoot: site.apiRoot,
    repositoryId: site.repositoryId,
    object,
  };
}

/** Name the claim that the flow addresses. */
function keyOf(rule: TriggerRule, object: string, at: Site = site): ObjectKey {
  return {
    projectId,
    ruleId: rule.id,
    ...objectAt(object, at),
  };
}

/** Name the run of a rule and object. */
function runOf(rule: TriggerRule, object = "issue/7", at: Site = site) {
  return triggerKey(projectId, rule.id, objectAt(object, at)).runId;
}

/** Build the whole command of a start, without a profile. */
function commandFor(rule: TriggerRule, number = 7, at: Site = site): StartCommand {
  const object = objectAt(`issue/${number}`, at);

  const { runId, executionId, requestId } = triggerKey(projectId, rule.id, object);

  return {
    projectId,
    actorId,
    taskId: "TASK-one",
    runId,
    executionId,
    requestId,
    issue: `${at.alias}#${number}`,
  };
}

/** Build the claim that the flow asks for. */
function wantedFor(rule: TriggerRule, number = 7, at: Site = site): NewClaim {
  if (rule.event !== "issue") {
    throw Error("Only an issue rule claims a start.");
  }

  const command = commandFor(rule, number, at);

  const { runId = "", executionId = "" } = command;

  return {
    actorId,
    ruleDigest: ruleDigest(rule),
    limits: rule.limits,
    runId,
    executionId,
    command,
  };
}

/** Put a claim into the store, as an earlier evaluation would leave it. */
function seedClaim(world: World, number: number, change: Partial<Claim> = {}) {
  const { limits: _limits, ...fields } = wantedFor(issueRule, number);

  putClaim(world, keyOf(issueRule, `issue/${number}`), {
    ...fields,
    state: "pending",
    attempts: 1,
    ...change,
  });
}

/** Build a decision row of the first site. */
function row(
  rule: TriggerRule | null,
  object: string | null,
  outcome: NewDecision["outcome"],
  reason: NewDecision["reason"],
  runId: string | null = null,
): NewDecision {
  return {
    projectId,
    ruleId: rule?.id ?? null,
    apiRoot: site.apiRoot,
    repositoryId: site.repositoryId,
    object,
    outcome,
    reason,
    runId,
  };
}

/** Expect the two calls before every decision that reads the host. */
function reading(object: string, alias = "origin"): Call[] {
  return [
    ["nextRead"],
    [
      "readFacts",
      {
        alias,
        object,
      },
    ],
  ];
}

/** Expect every call of a start that succeeds. */
function starting(number = 7): Call[] {
  const object = `issue/${number}`;

  const key = keyOf(issueRule, object);

  return [
    ...reading(object),
    ["claimStart", key, wantedFor(issueRule, number)],
    ["submit", commandFor(issueRule, number)],
    ["settleClaim", key],
    ["recordDecision", row(issueRule, object, "start", null, runOf(issueRule, object))],
  ];
}

/** Expect the outcome of a start. */
function started(number = 7, repeated = false) {
  const object = `issue/${number}`;

  return {
    _tag: "start",
    ruleId: issueRule.id,
    object,
    runId: runOf(issueRule, object),
    repeated,
  };
}

/** Expect an outcome without an effect. */
function ignored(rule: TriggerRule | null, object: string | null, reason: string) {
  return {
    _tag: "ignore",
    ruleId: rule?.id ?? null,
    object,
    reason,
  };
}

/** Expect an outcome that waits for a later attempt. */
function deferred(rule: TriggerRule, object: string, reason: string) {
  return {
    _tag: "defer",
    ruleId: rule.id,
    object,
    reason,
  };
}

/** Name the links of one change of the first site. */
function linkName(number: number) {
  return `${site.apiRoot} ${site.repositoryId} ${number}`;
}

/** Answer a change of the first site and link runs to it. */
function linkChange(
  world: World,
  number: number,
  runIds: readonly string[] = ["RUN-a"],
  facts: ChangeFacts = changeFacts({
    number,
    runs: [workflowRun("5")],
  }),
) {
  world.facts.set(`origin change/${number}`, Effect.succeed(facts));
  world.links.set(linkName(number), runIds);
}

/** Expect every call before the writes of a refresh. */
function refreshReading(rule: TriggerRule, number = 7): Call[] {
  const object = `change/${number}`;

  const named =
    rule.event === "ci"
      ? {
          workflow: rule.workflow,
        }
      : {};

  return [
    ["nextRead"],
    [
      "readFacts",
      {
        alias: "origin",
        object,
        ...named,
      },
    ],
    [
      "linkedRuns",
      projectId,
      {
        apiRoot: site.apiRoot,
        repositoryId: site.repositoryId,
        number,
      },
    ],
  ];
}

/** Expect the write of evidence for one run. */
function saving(
  rule: TriggerRule,
  sequence: number,
  runId = "RUN-a",
  runs: readonly WorkflowFacts[] = rule.event === "ci" ? [workflowRun("5")] : [],
  number = 7,
): Call {
  // The digest depends on this order of the fields.
  const evidence = {
    head,
    state: "open",
    runs,
  };

  return [
    "recordEvidence",
    {
      ...keyOf(rule, `change/${number}`),
      runId,
    },
    {
      sequence,
      digest: jsonDigest(evidence),
      evidence,
    },
  ];
}

/** Expect the row of a recorded refresh. */
function refreshRow(rule: TriggerRule, number = 7, runId = "RUN-a"): Call {
  return ["recordDecision", row(rule, `change/${number}`, "refresh", null, runId)];
}

/** Expect the outcome of a refresh. */
function refreshed(rule: TriggerRule, changed: boolean, number = 7, runIds = ["RUN-a"]) {
  return {
    _tag: "refresh",
    ruleId: rule.id,
    object: `change/${number}`,
    runIds,
    changed,
  };
}

describe(
  "identity",
  /** Cover section 3 of the design. */
  function identityCases() {
    const object = objectAt("issue/7");

    test(
      "name one command for equal input",
      /** The same input gives the same digest and IDs. */
      function nameOneCommand() {
        const key = triggerKey(projectId, "issue-start", object);

        const hex = key.digest.slice(0, 40);

        expect(
          triggerKey(projectId, "issue-start", {
            ...object,
          }),
        ).toEqual(key);

        expect(key).toEqual({
          digest: jsonDigest([
            projectId,
            "issue-start",
            object.apiRoot,
            object.repositoryId,
            object.object,
          ]),
          runId: `RUN-trigger-${hex}`,
          executionId: `EXEC-trigger-${hex}`,
          requestId: `REQUEST-trigger-${hex}`,
        });

        expect(key.digest).toMatch(/^[0-9a-f]{64}$/u);
        expect(key.requestId.length).toBeLessThan(128);
      },
    );

    test.each([
      {
        part: "project",
        other: triggerKey("PROJECT-two", "issue-start", object),
      },
      {
        part: "rule",
        other: triggerKey(projectId, "issue-other", object),
      },
      {
        part: "installation",
        other: triggerKey(projectId, "issue-start", {
          ...object,
          apiRoot: "https://github.example.com/api/v3",
        }),
      },
      {
        part: "repository",
        other: triggerKey(projectId, "issue-start", {
          ...object,
          repositoryId: "43",
        }),
      },
      {
        part: "object",
        other: triggerKey(projectId, "issue-start", objectAt("issue/8")),
      },
    ])(
      "name another command for another $part",
      /** No ID survives a change of one part. */
      function nameAnotherCommand({ other }) {
        const key = triggerKey(projectId, "issue-start", object);

        expect(other.digest).not.toBe(key.digest);
        expect(other.runId).not.toBe(key.runId);
        expect(other.executionId).not.toBe(key.executionId);
        expect(other.requestId).not.toBe(key.requestId);
      },
    );

    test(
      "ignore the order of the keys of a rule",
      /** A reordered source decodes to the same digest. */
      function ignoreKeyOrder() {
        const reordered = ruleFrom(Object.fromEntries(Object.entries(issueSource).reverse()));

        expect(ruleDigest(reordered)).toBe(ruleDigest(issueRule));
      },
    );

    test.each([
      {
        field: "id",
        change: {
          id: "issue-other",
        },
      },
      {
        field: "provider",
        change: {
          provider: "gitlab",
        },
      },
      {
        field: "repository",
        change: {
          repository: "mirror",
        },
      },
      {
        field: "enabled",
        change: {
          enabled: false,
        },
      },
      {
        field: "initiators",
        change: {
          initiators: [author, "2002"],
        },
      },
      {
        field: "taskId",
        change: {
          taskId: "TASK-two",
        },
      },
      {
        field: "profile",
        change: {
          profile: "careful",
        },
      },
      {
        field: "limits.active",
        change: {
          limits: {
            ...issueSource.limits,
            active: 3,
          },
        },
      },
      {
        field: "limits.starts",
        change: {
          limits: {
            ...issueSource.limits,
            starts: 6,
          },
        },
      },
      {
        field: "limits.windowSeconds",
        change: {
          limits: {
            ...issueSource.limits,
            windowSeconds: 61,
          },
        },
      },
      {
        field: "limits.attempts",
        change: {
          limits: {
            ...issueSource.limits,
            attempts: 4,
          },
        },
      },
    ])(
      "change the digest of a rule with its $field",
      /** A claim of the older content no longer matches. */
      function changeDigest({ change }) {
        const edited = ruleFrom({
          ...issueSource,
          ...change,
        });

        expect(ruleDigest(edited)).not.toBe(ruleDigest(issueRule));
      },
    );
  },
);

describe(
  "start, refresh and repetition",
  /** Cover steps 3, 4, 5 and 7 of the flow. */
  function effectCases() {
    it.effect(
      "start one run for an eligible issue",
      /** The command holds nothing but the fields of a start. */
      function startRun() {
        const world = makeWorld(issueRule);

        return Effect.gen(
          /** Evaluate the issue once. */
          function* startOnce() {
            const outcomes = yield* evaluate(world, "issue/7", "issue");

            expect(outcomes).toEqual([started()]);
            expect(world.calls).toEqual(starting());
          },
        );
      },
    );

    it.effect(
      "put the profile of the rule into the command",
      /** The profile is the only optional field of the command. */
      function sendProfile() {
        const profiled = ruleFrom({
          ...issueSource,
          profile: "careful",
        });

        const world = makeWorld(profiled);

        return Effect.gen(
          /** Evaluate the issue once. */
          function* startWithProfile() {
            yield* evaluate(world, "issue/7", "issue");

            expect([...world.receipts.values()]).toEqual([
              {
                ...commandFor(profiled),
                profile: "careful",
              },
            ]);
          },
        );
      },
    );

    it.effect(
      "refresh every linked run once for one state",
      /** An equal second read writes no new decision row and submits nothing. */
      function refreshOnce() {
        const world = makeWorld(ciRule);

        const runIds = ["RUN-a", "RUN-b"];

        linkChange(world, 7, runIds);

        return Effect.gen(
          /** Evaluate the same state twice. */
          function* refreshTwice() {
            const first = yield* evaluate(world, "change/7", "ci");

            expect(first).toEqual([refreshed(ciRule, true, 7, runIds)]);

            expect(world.calls).toEqual([
              ...refreshReading(ciRule),
              saving(ciRule, 1, "RUN-a"),
              saving(ciRule, 1, "RUN-b"),
              refreshRow(ciRule, 7, "RUN-a"),
              refreshRow(ciRule, 7, "RUN-b"),
            ]);

            world.calls.length = 0;

            const second = yield* evaluate(world, "change/7", "ci");

            expect(second).toEqual([refreshed(ciRule, false, 7, runIds)]);

            expect(world.calls).toEqual([
              ...refreshReading(ciRule),
              saving(ciRule, 2, "RUN-a"),
              saving(ciRule, 2, "RUN-b"),
            ]);
          },
        );
      },
    );

    it.effect(
      "submit one start for one object under any delivery",
      /** Another delivery repeats the answer, another object gives another run. */
      function repeatStart() {
        const world = makeWorld(issueRule);

        world.open = [entry("D-1", "issue/7")];

        return Effect.gen(
          /** Deliver the same object twice and then another one. */
          function* deliverAgain() {
            yield* drain(world);

            world.calls.length = 0;
            world.open = [entry("D-2", "issue/7")];

            const again = yield* drain(world);

            expect(again).toEqual([started(7, true)]);

            expect(world.calls).toEqual([
              ...reading("issue/7"),
              ["claimStart", keyOf(issueRule, "issue/7"), wantedFor(issueRule)],
              ["settle", "D-2"],
            ]);

            world.facts.set(
              "origin issue/8",
              Effect.succeed(
                issueFacts({
                  number: 8,
                }),
              ),
            );

            const other = yield* evaluate(world, "issue/8", "issue");

            expect(other).toEqual([started(8)]);

            expect([...world.receipts.values()]).toEqual([
              commandFor(issueRule, 7),
              commandFor(issueRule, 8),
            ]);
          },
        );
      },
    );

    it.effect.each([
      {
        step: "claimStart" as const,
        open: ["D-1"],
        next: [...starting(), ["settle", "D-1"]],
      },
      {
        step: "submit" as const,
        open: ["D-1"],
        next: [
          ...reading("issue/7"),
          ["claimStart", keyOf(issueRule, "issue/7"), wantedFor(issueRule)],
          ["settle", "D-1"],
        ],
      },
      {
        step: "settleClaim" as const,
        open: ["D-1"],
        next: [
          ...reading("issue/7"),
          ["claimStart", keyOf(issueRule, "issue/7"), wantedFor(issueRule)],
          ["settle", "D-1"],
        ],
      },
      {
        step: "recordDecision" as const,
        open: ["D-1"],
        next: [
          ...reading("issue/7"),
          ["claimStart", keyOf(issueRule, "issue/7"), wantedFor(issueRule)],
          ["settle", "D-1"],
        ],
      },
      {
        step: "settle" as const,
        open: [],
        next: [],
      },
    ])(
      "recover from a crash after $step",
      /** The next drain ends with one run, one receipt and no open entry. */
      function recover({ step, open, next }) {
        const world = makeWorld(issueRule);

        world.open = [entry("D-1", "issue/7")];
        world.faults.push({
          step,
          when: "after",
        });

        return Effect.gen(
          /** Crash once and drain again. */
          function* crashAndDrain() {
            const crashed = yield* Effect.exit(drain(world));

            expect(Exit.isFailure(crashed)).toBe(true);
            expect(world.open.map(idOf)).toEqual(open);

            world.calls.length = 0;

            yield* drain(world);

            expect(world.calls).toEqual(next);
            expect([...world.runs]).toEqual([runOf(issueRule)]);
            expect([...world.receipts.values()]).toEqual([commandFor(issueRule)]);
            expect(world.open).toEqual([]);
          },
        );
      },
    );

    it.effect(
      "submit the saved command of a pending claim",
      /** The stored command is sent, not one that is built again. */
      function submitSaved() {
        const world = makeWorld(issueRule);

        const saved = {
          ...commandFor(issueRule),
          issue: "saved#7",
        };

        seedClaim(world, 7, {
          command: saved,
        });

        return Effect.gen(
          /** Evaluate the claimed object. */
          function* resume() {
            yield* evaluate(world, "issue/7", "issue");

            expect([...world.receipts.values()]).toEqual([saved]);
          },
        );
      },
    );
  },
);

/** Read the ID of an entry. */
function idOf({ id }: OpenEntry) {
  return id;
}

/** Describe one cause of a deferred start and its removal. */
type Cause = {
  /** Name the cause. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: string;

  /** Create the cause. */
  readonly arrange: (world: World) => void;

  /** Remove the cause. */
  readonly mend: (world: World) => void;

  /** Name the calls between the read and the decision. */
  readonly tried:
    /** The flow stops after the read. */
    | "read"
    /** The store refuses or keeps the claim. */
    | "claim"
    /** The submission is not confirmed. */
    | "submit";
};

/** Answer the sound issue again. */
function answerIssue(world: World) {
  world.facts.set("origin issue/7", Effect.succeed(issueFacts()));
}

/** Let the host refuse the object. */
function hideIssue(world: World) {
  const refusal = new RepositoryFailure({
    instance: "github",
    reason: "Refused",
  });

  world.facts.set("origin issue/7", Effect.fail(refusal));
}

/** Let the present access facts forbid the read. */
function forbidRead(world: World) {
  const refusal = new AccessDenied({
    reason: "grant",
  });

  world.facts.set("origin issue/7", Effect.fail(refusal));
}

/** Confirm submissions again. */
function confirmSubmit(world: World) {
  world.submitResult = "started";
}

/** Deny the start. */
function denySubmit(world: World) {
  world.submitResult = "denied";
}

/** Answer with a conflict. */
function conflictSubmit(world: World) {
  world.submitResult = "conflict";
}

/** Fail to answer a submission. */
function loseSubmit(world: World) {
  world.submitResult = "unavailable";
}

/** Fill both places of the rule with other objects. */
function fillRule(world: World) {
  seedClaim(world, 8);
  seedClaim(world, 9);
}

/** End both other claims. */
function freeRule(world: World) {
  seedClaim(world, 8, {
    state: "cancelled",
  });
  seedClaim(world, 9, {
    state: "cancelled",
  });
}

/** Let another actor hold the start. */
function claimByOther(world: World) {
  seedClaim(world, 7, {
    actorId: "ACTOR-other",
  });
}

/** Use every attempt of the claim. */
function exhaustClaim(world: World) {
  seedClaim(world, 7, {
    attempts: 3,
  });
}

/** End the claim of the object without a run. */
function cancelClaim(world: World) {
  seedClaim(world, 7, {
    state: "cancelled",
  });
}

/** Supply every cause that keeps an entry open. */
const causes: readonly Cause[] = [
  {
    name: "an unreadable object",
    reason: "unreadable",
    arrange: hideIssue,
    mend: answerIssue,
    tried: "read",
  },
  {
    name: "a denied read",
    reason: "denied",
    arrange: forbidRead,
    mend: answerIssue,
    tried: "read",
  },
  {
    name: "a denied submit",
    reason: "denied",
    arrange: denySubmit,
    mend: confirmSubmit,
    tried: "submit",
  },
  {
    name: "a conflicting submit",
    reason: "unreadable",
    arrange: conflictSubmit,
    mend: confirmSubmit,
    tried: "submit",
  },
  {
    name: "an unconfirmed submit",
    reason: "unreadable",
    arrange: loseSubmit,
    mend: confirmSubmit,
    tried: "submit",
  },
  {
    name: "a limit",
    reason: "limit",
    arrange: fillRule,
    mend: freeRule,
    tried: "claim",
  },
  {
    name: "a claim of another actor",
    reason: "claimed",
    arrange: claimByOther,
    mend: cancelClaim,
    tried: "claim",
  },
  {
    name: "exhausted attempts",
    reason: "attempts",
    arrange: exhaustClaim,
    mend: cancelClaim,
    tried: "claim",
  },
];

/** Expect the calls of a deferred start. */
function deferring({ tried, reason }: Cause): Call[] {
  const claim: Call = ["claimStart", keyOf(issueRule, "issue/7"), wantedFor(issueRule)];

  const submit: Call = ["submit", commandFor(issueRule)];

  const between = {
    read: [],
    claim: [claim],
    submit: [claim, submit],
  }[tried];

  const decision = {
    ...row(issueRule, "issue/7", "defer", null),
    reason,
  };

  return [...reading("issue/7"), ...between, ["recordDecision", decision]];
}

describe(
  "reasons to start nothing",
  /** Cover the screen and the checks of one rule. */
  function reasonCases() {
    it.effect.each([
      {
        name: "no rule",
        world: makeWorld(),
        rule: null,
        reason: "no-rule" as const,
        before: [],
      },
      {
        name: "a disabled rule",
        world: makeWorld(
          ruleFrom({
            ...issueSource,
            enabled: false,
          }),
        ),
        rule: issueRule,
        reason: "disabled" as const,
        before: [["settleClaim", keyOf(issueRule, "issue/7")] as const],
      },
      {
        name: "an unproven reader",
        world: {
          ...makeWorld(issueRule),
          sites: [
            {
              ...site,
              reader: "unproven" as const,
            },
          ],
        },
        rule: issueRule,
        reason: "unproven-reader" as const,
        before: [],
      },
    ])(
      "read nothing with $name",
      /** The decision is the only effect, while the sound rule starts. */
      function screenOut({ world, rule, reason, before }) {
        const sound = makeWorld(issueRule);

        return Effect.gen(
          /** Evaluate with and without the defect. */
          function* compare() {
            const outcomes = yield* evaluate(world, "issue/7", "issue");

            expect(outcomes).toEqual([ignored(rule, "issue/7", reason)]);

            expect(world.calls).toEqual([
              ...before,
              ["recordDecision", row(rule, "issue/7", "ignore", reason)],
            ]);

            expect(yield* evaluate(sound, "issue/7", "issue")).toEqual([started()]);
          },
        );
      },
    );

    it.effect(
      "start nothing for an issue that Tessera wrote, also on its comment",
      /** Both entries of the object are judged once and settled. */
      function ignoreOwn() {
        const world = makeWorld(issueRule);

        world.facts.set(
          "origin issue/7",
          Effect.succeed(
            issueFacts({
              own: true,
            }),
          ),
        );
        world.open = [entry("D-issue", "issue/7"), entry("D-comment", "issue/7")];

        return Effect.gen(
          /** Drain the echo and then the same object of a person. */
          function* drainEcho() {
            const outcomes = yield* drain(world);

            expect(outcomes).toEqual([ignored(issueRule, "issue/7", "own")]);

            expect(world.calls).toEqual([
              ...reading("issue/7"),
              ["recordDecision", row(issueRule, "issue/7", "ignore", "own")],
              ["settle", "D-issue"],
              ["settle", "D-comment"],
            ]);

            answerIssue(world);

            expect(yield* evaluate(world, "issue/7", "issue")).toEqual([started()]);
          },
        );
      },
    );

    it.effect(
      "refresh nothing for a change without a link",
      /** The same change with a link is refreshed. */
      function ignoreUnlinked() {
        const world = makeWorld(changeRule);

        linkChange(world, 7, []);

        return Effect.gen(
          /** Evaluate without and with a link. */
          function* compare() {
            const unlinked = yield* evaluate(world, "change/7", "change");

            expect(unlinked).toEqual([ignored(changeRule, "change/7", "unlinked")]);

            expect(world.calls).toEqual([
              ...refreshReading(changeRule),
              ["recordDecision", row(changeRule, "change/7", "ignore", "unlinked")],
            ]);

            linkChange(world, 7);

            const linked = yield* evaluate(world, "change/7", "change");

            expect(linked).toEqual([refreshed(changeRule, true)]);
          },
        );
      },
    );
  },
);

describe(
  "order of reads",
  /** Cover two evaluations that overlap. */
  function orderCases() {
    it.effect(
      "keep the evidence of the later read when the earlier one answers last",
      /** The earlier number arrives late and changes nothing. */
      function keepNewer() {
        const world = makeWorld(ciRule);

        const newer = changeFacts({
          runs: [workflowRun("6")],
        });

        const older = changeFacts({
          runs: [workflowRun("5")],
        });

        /** Let a whole second evaluation run before the first read is answered. */
        const answerLast = Effect.gen(function* overtake() {
          world.facts.set("origin change/7", Effect.succeed(newer));

          const second = yield* Effect.orDie(evaluate(world, "change/7", "ci"));

          expect(second).toEqual([refreshed(ciRule, true)]);

          return older;
        });

        linkChange(world, 7);
        world.facts.set("origin change/7", answerLast);

        return Effect.gen(
          /** Evaluate the overtaken read. */
          function* evaluateFirst() {
            const first = yield* evaluate(world, "change/7", "ci");

            expect(first).toEqual([refreshed(ciRule, false)]);

            const [nextRead, readFacts, linkedRuns] = refreshReading(ciRule);

            expect(world.calls).toEqual([
              nextRead,
              readFacts,
              nextRead,
              readFacts,
              linkedRuns,
              saving(ciRule, 2, "RUN-a", [workflowRun("6")]),
              refreshRow(ciRule),
              linkedRuns,
              saving(ciRule, 1, "RUN-a", [workflowRun("5")]),
            ]);

            expect([...world.evidence.values()].map(sequenceOf)).toEqual([2]);
          },
        );
      },
    );
  },
);

/** Read the number of a saved evidence. */
function sequenceOf({ sequence }: Row) {
  return sequence;
}

/** Expect every call of the first refresh of a linked change. */
function refreshing(rule: TriggerRule, number: number): Call[] {
  const runs = rule.event === "ci" ? [workflowRun("5")] : [];

  return [
    ...refreshReading(rule, number),
    saving(rule, expect.any(Number), "RUN-a", runs, number),
    refreshRow(rule, number),
  ];
}

/** Expect the question for the linked changes of the first site. */
const askingChanges: Call = [
  "linkedChanges",
  projectId,
  {
    apiRoot: site.apiRoot,
    repositoryId: site.repositoryId,
  },
  20,
];

/** Link a list of changes and keep their order. */
function linkChanges(world: World, numbers: readonly number[]) {
  world.changes.set(`${site.apiRoot} ${site.repositoryId}`, numbers);

  for (const number of numbers) {
    linkChange(world, number);
  }
}

describe(
  "drain",
  /** Cover steps 1 and 2 of the flow. */
  function drainCases() {
    it.effect.each([
      {
        kind: "push" as const,
        object: null,
        rule: pushRule,
      },
      {
        kind: "ci" as const,
        object: "run/900",
        rule: ciRule,
      },
    ])(
      "reach the linked changes of a $kind entry with the rules of its kind",
      /** A workflow run counts as no object. The store orders the changes, and all is settled. */
      function reachChanges({ kind, object, rule }) {
        const world = makeWorld(changeRule, pushRule, ciRule);

        linkChanges(world, [9, 3]);
        world.open = [entry("D-1", object, kind), entry("D-2", null, kind)];

        return Effect.gen(
          /** Drain the entries without an object. */
          function* drainRepository() {
            const outcomes = yield* drain(world);

            expect(outcomes).toEqual([refreshed(rule, true, 9), refreshed(rule, true, 3)]);

            expect(world.calls).toEqual([
              askingChanges,
              ...refreshing(rule, 9),
              ...refreshing(rule, 3),
              ["settle", "D-1"],
              ["settle", "D-2"],
            ]);
          },
        );
      },
    );

    it.effect(
      "evaluate at most 20 linked changes",
      /** The twenty-first change waits for a later event. */
      function limitChanges() {
        const world = makeWorld(pushRule);

        const numbers = Array.from(Array(21).keys(), numberAt);

        linkChanges(world, numbers);
        world.open = [entry("D-1", null, "push")];

        return Effect.gen(
          /** Drain one push. */
          function* drainPush() {
            const outcomes = yield* drain(world);

            expect(outcomes).toEqual(numbers.slice(0, 20).map(refreshedByPush));
          },
        );
      },
    );

    it.effect(
      "ignore a push without a linked change",
      /** One outcome without a rule and an object settles the entry. */
      function ignorePush() {
        const world = makeWorld(pushRule);

        world.open = [entry("D-1", null, "push")];

        return Effect.gen(
          /** Drain a push of a repository without links. */
          function* drainPush() {
            const outcomes = yield* drain(world);

            expect(outcomes).toEqual([ignored(null, null, "unlinked")]);

            expect(world.calls).toEqual([
              askingChanges,
              ["recordDecision", row(null, null, "ignore", "unlinked")],
              ["settle", "D-1"],
            ]);
          },
        );
      },
    );

    it.effect(
      "keep open only the entries of the object with a deferred outcome",
      /** The entries of another object are settled. */
      function keepDeferred() {
        const world = makeWorld(issueRule);

        hideIssue(world);
        world.facts.set(
          "origin issue/8",
          Effect.succeed(
            issueFacts({
              number: 8,
            }),
          ),
        );

        world.open = [entry("D-1", "issue/7"), entry("D-2", "issue/8"), entry("D-3", "issue/7")];

        return Effect.gen(
          /** Drain two objects. */
          function* drainBoth() {
            const outcomes = yield* drain(world);

            expect(outcomes).toEqual([deferred(issueRule, "issue/7", "unreadable"), started(8)]);

            expect(world.calls).toEqual([
              ...reading("issue/7"),
              [
                "recordDecision",
                {
                  ...row(issueRule, "issue/7", "defer", null),
                  reason: "unreadable",
                },
              ],
              ...starting(8),
              ["settle", "D-2"],
            ]);

            expect(world.open.map(idOf)).toEqual(["D-1", "D-3"]);
          },
        );
      },
    );

    it.effect(
      "keep the entry open if one of two rules defers",
      /** The other rule still starts. */
      function keepForOneRule() {
        const second = ruleFrom({
          ...issueSource,
          id: "issue-other",
        });

        const world = makeWorld(issueRule, second);

        const { limits: _limits, ...fields } = wantedFor(second);

        putClaim(world, keyOf(second, "issue/7"), {
          ...fields,
          actorId: "ACTOR-other",
          state: "pending",
          attempts: 1,
        });

        world.open = [entry("D-1", "issue/7")];

        return Effect.gen(
          /** Drain one object with two rules. */
          function* drainObject() {
            const outcomes = yield* drain(world);

            expect(outcomes).toEqual([started(), deferred(second, "issue/7", "claimed")]);
            expect(world.open.map(idOf)).toEqual(["D-1"]);
          },
        );
      },
    );

    it.effect(
      "stop the drain at a failure of the store",
      /** Nothing after the failed call happens, and a later drain does all of it. */
      function stopOnFailure() {
        const world = makeWorld(issueRule);

        world.facts.set(
          "origin issue/8",
          Effect.succeed(
            issueFacts({
              number: 8,
            }),
          ),
        );
        world.open = [entry("D-1", "issue/7"), entry("D-2", "issue/8")];
        world.faults.push({
          step: "claimStart",
          when: "before",
        });

        return Effect.gen(
          /** Drain with the failure and without it. */
          function* drainTwice() {
            const failure = yield* Effect.flip(drain(world));

            expect(failure).toEqual(new TriggerUnavailable());

            expect(world.calls).toEqual([
              ...reading("issue/7"),
              ["claimStart", keyOf(issueRule, "issue/7"), wantedFor(issueRule)],
            ]);

            expect(world.open.map(idOf)).toEqual(["D-1", "D-2"]);

            expect(yield* drain(world)).toEqual([started(), started(8)]);
            expect(world.open).toEqual([]);
          },
        );
      },
    );
  },
);

/** Number the changes from 1. */
function numberAt(index: number) {
  return index + 1;
}

/** Expect the first refresh of a change by the push rule. */
function refreshedByPush(number: number) {
  return refreshed(pushRule, true, number);
}

describe(
  "two repositories",
  /** Cover the match of a rule with its site. */
  function siteCases() {
    const mirror: Site = {
      ...site,
      alias: "mirror",
      repositoryId: "43",
    };

    const enterprise: Site = {
      ...site,
      alias: "enterprise",
      apiRoot: "https://github.example.com/api/v3",
    };

    const mirrorRule = ruleFrom({
      ...issueSource,
      id: "issue-mirror",
      repository: "mirror",
    });

    const enterpriseRule = ruleFrom({
      ...issueSource,
      id: "issue-enterprise",
      repository: "enterprise",
    });

    it.effect.each([
      {
        at: mirror,
        rule: mirrorRule,
      },
      {
        at: enterprise,
        rule: enterpriseRule,
      },
    ])(
      "ask only the rules of $at.alias for the same number",
      /** The command names the alias of the object. */
      function matchAlias({ at, rule }) {
        const world = makeWorld(issueRule, mirrorRule, enterpriseRule);

        world.sites = [site, mirror, enterprise];

        world.facts.set(
          `${at.alias} issue/7`,
          Effect.succeed(
            issueFacts({
              repositoryId: at.repositoryId,
            }),
          ),
        );

        return Effect.gen(
          /** Evaluate the object of one site. */
          function* evaluateSite() {
            const outcomes = yield* evaluate(world, "issue/7", "issue", at);

            expect(outcomes).toEqual([
              {
                _tag: "start",
                ruleId: rule.id,
                object: "issue/7",
                runId: runOf(rule, "issue/7", at),
                repeated: false,
              },
            ]);

            expect([...world.receipts.values()]).toEqual([commandFor(rule, 7, at)]);
          },
        );
      },
    );
  },
);

describe(
  "no text and no write",
  /** Cover what the session can do at all. */
  function writeCases() {
    test(
      "offer no write to a host",
      /** The keys of the session are reads, the ordinary start and the store. */
      function listSession() {
        expectTypeOf<keyof TriggerSession>().toEqualTypeOf<
          /** Name the project. */
          | "projectId"
          /** Name the actor. */
          | "actorId"
          /** Read the rules. */
          | "rules"
          /** List the repositories. */
          | "sites"
          /** Read a host. */
          | "readFacts"
          /** Submit the ordinary start. */
          | "submit"
          /** Keep the progress. */
          | "store"
        >();
      },
    );
  },
);

describe(
  "deferred and changed starts",
  /** Cover steps 4, 6 and the rules of each object. */
  function deferCases() {
    it.effect.each(causes)(
      "keep the entry open for $name",
      /** The same entry succeeds after the cause is gone. */
      function deferAndRetry(cause) {
        const world = makeWorld(issueRule);

        world.open = [entry("D-1", "issue/7")];
        cause.arrange(world);

        return Effect.gen(
          /** Drain with the cause and without it. */
          function* drainTwice() {
            const first = yield* drain(world);

            expect(first).toEqual([deferred(issueRule, "issue/7", cause.reason)]);
            expect(world.calls).toEqual(deferring(cause));
            expect(world.open.map(idOf)).toEqual(["D-1"]);

            world.calls.length = 0;
            cause.mend(world);

            const second = yield* drain(world);

            expect(second).toEqual([started()]);
            expect(world.calls).toEqual([...starting(), ["settle", "D-1"]]);
          },
        );
      },
    );

    it.effect(
      "cancel a pending claim of a disabled rule",
      /** Nothing is read, and a claim with a run stays started. */
      function disableClaimed() {
        const disabled = ruleFrom({
          ...issueSource,
          enabled: false,
        });

        const pending = makeWorld(disabled);
        const submitted = makeWorld(disabled);

        const key = keyOf(issueRule, "issue/7");

        seedClaim(pending, 7);
        seedClaim(submitted, 7);
        submitted.runs.add(runOf(issueRule));

        return Effect.gen(
          /** Evaluate both claims. */
          function* settleBoth() {
            const cancelled = yield* evaluate(pending, "issue/7", "issue");
            const kept = yield* evaluate(submitted, "issue/7", "issue");

            expect(cancelled).toEqual([ignored(issueRule, "issue/7", "rule-changed")]);

            expect(pending.calls).toEqual([
              ["settleClaim", key],
              ["recordDecision", row(issueRule, "issue/7", "ignore", "rule-changed")],
            ]);

            expect(kept).toEqual([ignored(issueRule, "issue/7", "disabled")]);
            expect(submitted.claims.get(claimName(key))?.claim.state).toBe("started");
          },
        );
      },
    );

    it.effect(
      "cancel a pending claim of an edited rule and claim again",
      /** The old command is never sent, and the next evaluation uses the new rule. */
      function editClaimed() {
        const edited = ruleFrom({
          ...issueSource,
          taskId: "TASK-two",
        });

        const world = makeWorld(edited);

        const key = keyOf(issueRule, "issue/7");

        seedClaim(world, 7);

        return Effect.gen(
          /** Evaluate the claimed object twice. */
          function* evaluateTwice() {
            const first = yield* evaluate(world, "issue/7", "issue");

            expect(first).toEqual([ignored(issueRule, "issue/7", "rule-changed")]);

            expect(world.calls).toEqual([
              ...reading("issue/7"),
              [
                "claimStart",
                key,
                {
                  ...wantedFor(issueRule),
                  ruleDigest: ruleDigest(edited),
                  command: {
                    ...commandFor(issueRule),
                    taskId: "TASK-two",
                  },
                },
              ],
              ["settleClaim", key],
              ["recordDecision", row(issueRule, "issue/7", "ignore", "rule-changed")],
            ]);

            const second = yield* evaluate(world, "issue/7", "issue");

            expect(second).toEqual([started()]);

            expect([...world.receipts.values()]).toEqual([
              {
                ...commandFor(issueRule),
                taskId: "TASK-two",
              },
            ]);
          },
        );
      },
    );

    it.effect(
      "keep a submitted claim of an edited rule",
      /** The existing run answers as a repeated start. */
      function editSubmitted() {
        const world = makeWorld(
          ruleFrom({
            ...issueSource,
            taskId: "TASK-two",
          }),
        );

        seedClaim(world, 7);
        world.runs.add(runOf(issueRule));

        return Effect.gen(
          /** Evaluate the submitted object. */
          function* evaluateSubmitted() {
            const outcomes = yield* evaluate(world, "issue/7", "issue");

            expect(outcomes).toEqual([started(7, true)]);
            expect([...world.receipts.values()]).toEqual([]);
          },
        );
      },
    );

    it.effect(
      "submit nothing for a removed rule",
      /** The store cannot list claims, so a removed rule is only a missing one. */
      function removeClaimed() {
        const world = makeWorld();

        seedClaim(world, 7);

        return Effect.gen(
          /** Evaluate without any rule. */
          function* evaluateRemoved() {
            const outcomes = yield* evaluate(world, "issue/7", "issue");

            expect(outcomes).toEqual([ignored(null, "issue/7", "no-rule")]);

            expect(world.calls).toEqual([
              ["recordDecision", row(null, "issue/7", "ignore", "no-rule")],
            ]);
          },
        );
      },
    );

    it.effect(
      "read the rules again for each object",
      /** A rule that is disabled after the first object is not used for the second. */
      function reloadRules() {
        const world = makeWorld(issueRule);

        /** Disable the rule while the first object is read. */
        function answerAndDisable() {
          world.rules = [
            ruleFrom({
              ...issueSource,
              enabled: false,
            }),
          ];

          return Effect.succeed(issueFacts());
        }

        world.facts.set("origin issue/7", Effect.suspend(answerAndDisable));
        world.open = [entry("D-1", "issue/7"), entry("D-2", "issue/8")];

        return Effect.gen(
          /** Drain both objects. */
          function* drainBoth() {
            const outcomes = yield* drain(world);

            expect(outcomes).toEqual([started(), ignored(issueRule, "issue/8", "disabled")]);

            expect(world.calls).toEqual([
              ...starting(),
              ["settle", "D-1"],
              ["settleClaim", keyOf(issueRule, "issue/8")],
              ["recordDecision", row(issueRule, "issue/8", "ignore", "disabled")],
              ["settle", "D-2"],
            ]);
          },
        );
      },
    );
  },
);
