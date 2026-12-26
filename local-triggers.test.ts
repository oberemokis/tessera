import { once } from "node:events";
import { createServer } from "node:http";
import { PgClient } from "@effect/sql-pg";
import { Effect, Fiber, Redacted, Result, Schedule, Schema as S, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect, test } from "vitest";
import { type Connection, terminal } from "./api/cli-fixture.ts";
import { tcpPort } from "./api/local-fixture.ts";
import { connect } from "./api/mcp-fixture.ts";
import { subscriptionFor } from "./api/webhook-fixture.ts";
import { Key } from "./core/guided.ts";
import { decodeReviewReceipt } from "./core/review-request.ts";
import type { TriggerRule } from "./core/trigger.ts";
import { sha256 } from "./digest.ts";
import {
  answer,
  approverSession,
  listen,
  owner,
  sessionGrant,
  setup,
  start,
} from "./local-api-fixture.ts";
import { type ClientSession, serveTriggers } from "./local-api.ts";
import { denyGuidedStart } from "./guided-fixture.ts";
import { savedIssue } from "./memory/repository-issue-fixture.ts";
import {
  issueBrief,
  type IssueSource,
  issueTarget,
  type SavedIssue,
} from "./memory/repository-issue.ts";
import { triggerKey } from "./orchestration/trigger.ts";
import { savedBinding, type OwnerFacts } from "./owner-fixture.ts";
import { AccessDenied } from "./policies/access.ts";
import { markBody } from "./policies/review-request.ts";
import type { EventKind, Subscription } from "./policies/subscription.ts";
import {
  firstSite,
  repositoryServers,
  routes,
  samplePath,
  secondSite,
  success,
} from "./runtime/repository-host-fixture.ts";
import { postgresSuite, type DatabaseFixture } from "./state/postgres-fixture.ts";
import { acceptEntry } from "./state/postgres-inbox.ts";
import { recordReview } from "./state/postgres-review-requests.ts";

/** List both wire formats. */
const forms = ["github", "gitlab"] as const;

/** Name one wire format. */
type Form = (typeof forms)[number];

/** Name the stage that reads the host for triggers. */
const stage = "STAGE-trigger";

/** Supply everything that the triggers of a session need. */
type Triggers = NonNullable<ClientSession["triggers"]>;

/** Supply one configured repository of a session. */
type Site = Triggers["sites"][number];

/** List the accounts that may start work, by the number that both hosts give them. */
const author = "7001";

/** Name the workflow of the CI rule in the form of one provider. */
const workflows = {
  github: ".github/workflows/ci.yml",
  gitlab: "push",
} as const;

/** Supply the head commit of the published change. */
const head = "b".repeat(40);

/** Supply the head commit after a push. */
const newerHead = "c".repeat(40);

/** Supply a text of the host that no stored row may contain. */
const hostText = "Private words of the author";

/** Build the rules of one repository, one for each event. */
function rulesFor(form: Form, alias: string): readonly TriggerRule[] {
  const initiators = [author] as const;

  const common = {
    provider: form,
    repository: alias,
    enabled: true,
    initiators,
  };

  return [
    {
      ...common,
      id: "issue-start",
      event: "issue",
      taskId: start.taskId,
      limits: {
        active: 10,
        starts: 20,
        windowSeconds: 3600,
        attempts: 3,
      },
    },
    {
      ...common,
      id: "change-refresh",
      event: "change",
    },
    {
      ...common,
      id: "push-refresh",
      event: "push",
    },
    {
      ...common,
      id: "ci-refresh",
      event: "ci",
      workflow: workflows[form],
    },
  ];
}

/** Declare that the test controls the host, since only GitHub's own service is a proven reader. */
function controlledSite(site: Site): Site {
  return {
    ...site,
    controlled: true,
  };
}

/** Keep every part of an issue except its comments. */
function isNoComment({ part }: SavedIssue["statements"][number]) {
  return part !== "comment";
}

/** Capture an issue of the sample repository under the number of its reference. */
function captureSample(reference: string) {
  const number = Number(reference.split("#").at(-1));

  const { issue, statements } = savedIssue();

  return savedIssue({
    issue: {
      ...issue,
      number,
    },

    // An unreviewed comment would stop the approval, which needs its own review.
    statements: statements.filter(isNoComment),
  });
}

/** Serve the issues of every start from memory. The host answers only what a trigger reads. */
function sampleIssues(): IssueSource {
  return {
    /** Receive the issue as if the host had just shown it. */
    capture: (reference) => Effect.succeed(captureSample(reference)),

    /** Name the issue of a reference. */
    locate: (reference) => Effect.succeed(targetOf(captureSample(reference))),

    /** Report that nobody edited the issue. */
    recheck: () => Effect.succeed(unchanged),

    /** Permit every reading. */
    confirm: () => Effect.void,

    /** Write the task brief as a real source does. */
    brief: (saved) => issueBrief(saved),
  };
}

/** State that the issue is still the captured one. */
const unchanged = {
  current: true,
};

/** Name a captured issue without its content. */
function targetOf({ binding, issue }: SavedIssue) {
  return issueTarget(binding, issue.number);
}

/** Describe a reviewer who may read exactly one repository. */
function readerFacts(alias: string) {
  const context = {
    actorId: owner.actorId,
    projectId: owner.projectId,
    stageId: stage,
    environment: "preview",
  };

  return {
    ...context,
    action: "repository.read",
    resource: {
      projectId: owner.projectId,
      target: alias,
    },
    lineage: [
      {
        ...context,
        target: alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  };
}

/** Connect one host and a listener whose session has the rules of its sample repository. */
function openScenario(database: DatabaseFixture["database"], form: Form = "github") {
  return Effect.gen(
    /** Install the journals, save the binding and open the listener. */
    function* open() {
      const session = yield* setup;

      const servers = yield* repositoryServers();

      const host = servers.host();

      const server = form === "github" ? servers.first : servers.second;

      const { alias } = form === "github" ? firstSite : secondSite;

      const bindingFacts: OwnerFacts = {
        role: "implementer",
        readable: new Set([alias]),
        project: start.projectId,
      };

      /** Verify the alias at its host. */
      function save() {
        return savedBinding(host, bindingFacts, {
          alias,
        });
      }

      const binding = yield* Effect.promise(save);

      const grant = sessionGrant();

      const present: Present = {
        rules: rulesFor(form, alias),
        readable: true,
        startable: true,
        taskPermitted: true,
        factReads: 0,
      };

      /** Read the repository grant of this moment. */
      function readGrant() {
        present.factReads += 1;

        if (!present.readable) {
          return Effect.fail(
            new AccessDenied({
              reason: "grant",
            }),
          );
        }

        return Effect.succeed(readerFacts(alias));
      }

      const subscription: Subscription = subscriptionFor(form, {
        projectId: owner.projectId,
        apiRoot: binding.apiRoot,
        repositoryId: binding.repositoryId,
      });

      /** Read the rules that are active now. */
      function rules() {
        return present.rules;
      }

      /** List the one subscription of the repository. */
      function subscriptions() {
        return [subscription];
      }

      const site = {
        destination: binding,
        host,
        facts: Effect.suspend(readGrant),
      };

      const refusing = denyGuidedStart(session.guided);

      const guided: ClientSession["guided"] = {
        ...session.guided,

        /** Capture the issue that a start names. */
        issues: sampleIssues,

        /** Ask the real host, but refuse a start while the scenario withdraws that grant. */
        allow: (key, action) => {
          const isWithdrawn = action === "start" && !present.startable;

          return !isWithdrawn && session.guided.allow(key, action);
        },

        /** Permit the task only while the scenario keeps it. */
        authorize: (command) => {
          const { authorize } = present.taskPermitted ? session.guided : refusing;

          return authorize(command);
        },
      };

      const connected: ClientSession = {
        ...session,
        allow: grant.allow,
        guided,
        triggers: {
          rules,
          sites: [controlledSite(site)],
          subscriptions,
          stage,
        },
      };

      const api = yield* listen(connected);

      return {
        database,
        form,
        session,
        connected,
        api,
        servers,
        server,
        alias,
        binding,
        subscription,
        present,
        grant,
      };
    },
  );
}

/** Hold the present permissions and rules, which a case changes between two calls. */
type Present = {
  /** Supply the rules that are active now. */
  rules: readonly TriggerRule[];

  /** Keep or withdraw the `repository.read` grant. */
  readable: boolean;

  /** Keep or withdraw the guided host grant of a start. */
  startable: boolean;

  /** Keep or withdraw the permission for the task of the issue rule. */
  taskPermitted: boolean;

  /** Count how often a session asked for its access facts. */
  factReads: number;
};

/** Receive everything of one connected case. */
type World = Effect.Success<ReturnType<typeof openScenario>>;

/** Read the triggers that every session of this file has. */
function triggersOf({ connected }: World) {
  const { triggers } = connected;

  if (triggers === undefined) {
    throw Error("The session has no triggers");
  }

  return triggers;
}

/** Replace a part of the triggers of the session. The open listener keeps its own. */
function withTriggers(world: World, changes: Partial<Triggers>): World {
  return {
    ...world,
    connected: {
      ...world.connected,
      triggers: {
        ...triggersOf(world),
        ...changes,
      },
    },
  };
}

/** Name the project of the sample repository at one host. */
const gitlabProject = "/projects/acme%2Fwidgets";

/** Show one issue at the host, with some fields replaced. */
function showIssue(
  { form, server }: World,
  number = 7,
  changes: Readonly<Record<string, unknown>> = {},
) {
  if (form === "github") {
    const repository = routes.github.repository(samplePath);

    server.answer(
      `${repository}/issues/${number}`,
      success({
        number,
        state: "open",
        title: hostText,
        body: hostText,
        user: {
          id: Number(author),
          login: hostText,
        },
        repository_url: server.apiRoot + repository,
        ...changes,
      }),
    );

    return;
  }

  server.answer(
    `${gitlabProject}/issues/${number}`,
    success({
      iid: number,
      project_id: 201,
      state: "opened",
      title: hostText,
      description: hostText,
      author: {
        id: Number(author),
        username: hostText,
      },
      ...changes,
    }),
  );
}

/** Write the pull request of one head as the host of the form shows it. */
function changeAnswer({ form }: World, sha: string, source?: number) {
  if (form === "github") {
    return success({
      number: 7,
      state: "open",
      merged: false,
      title: hostText,
      user: {
        id: Number(author),
      },
      head: {
        sha,
        repo: {
          id: source ?? 101,
        },
      },
      base: {
        repo: {
          id: 101,
        },
      },
    });
  }

  return success({
    iid: 7,
    state: "opened",
    title: hostText,
    author: {
      id: Number(author),
    },
    sha,
    source_project_id: source ?? 201,
    target_project_id: 201,
  });
}

/** Name the route of the sample change. */
function changeRoute({ form }: World) {
  return form === "github"
    ? `${routes.github.repository(samplePath)}/pulls/7`
    : `${gitlabProject}/merge_requests/7`;
}

/** Show the sample change and the successful run of its head. */
function showChange(world: World, sha: string) {
  const { form, server } = world;

  server.answer(changeRoute(world), changeAnswer(world, sha));

  if (form === "github") {
    server.answer(
      `${routes.github.repository(samplePath)}/actions/runs?head_sha=${sha}&per_page=100`,
      success({
        total_count: 1,
        workflow_runs: [
          {
            id: 5001,
            path: workflows.github,
            head_sha: sha,
            run_attempt: 1,
            status: "completed",
            conclusion: "success",
          },
        ],
      }),
    );

    return;
  }

  server.answer(
    `${gitlabProject}/pipelines?sha=${sha}&per_page=100`,
    success([
      {
        id: 5001,
        source: workflows.gitlab,
        sha,
        status: "success",
      },
    ]),
  );
}

/** Put one verified event into the inbox, as the webhook receiver does. */
function accept(
  { subscription }: World,
  kind: EventKind,
  object: string | null,
  deliveryId = "delivery-1",
  action = "opened",
) {
  return acceptEntry({
    subscription,
    event: {
      deliveryId,
      kind,
      repositoryId: subscription.repositoryId,
      object,
      revision: null,
      action,
      signedAt: null,
    },
    digest: sha256(`${deliveryId}/${kind}/${object}/${action}`),
  });
}

/** Receive the state of one inbox entry. */
type StateRow = {
  /** Receive `accepted` or `handled`. */
  readonly state: string;
};

/** Take the state of one entry. */
function stateOfEntry({ state }: StateRow) {
  return state;
}

/** Read the state of every inbox entry in the order of its arrival. */
const entryStates = Effect.gen(
  /** Query the inbox. */
  function* readStates() {
    const sql = yield* SqlClient.SqlClient;

    const rows =
      yield* sql<StateRow>`select state from tessera_webhook_inbox order by received_at, delivery_id`;

    return rows.map(stateOfEntry);
  },
);

/** Read every decision without its ID and time, the oldest first. */
const decisions = Effect.gen(
  /** Query the log of decisions. */
  function* readRows() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select rule_id, object, outcome, reason, run_id
      from tessera_trigger_decisions order by recorded_at, id`;
  },
);

/** Receive the identity of one run. */
type RunRow = {
  /** Receive the ID of the run. */
  readonly run_id: string;
};

/** Take the ID of one run. */
function idOfRun({ run_id }: RunRow) {
  return run_id;
}

/** Read the identity of every run. */
const runIds = Effect.gen(
  /** Query the runs. */
  function* readRuns() {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<RunRow>`select run_id from tessera_runs order by run_id`;

    return rows.map(idOfRun);
  },
);

/** Read again until the value is the wanted one, and fail after the deadline. */
function eventually<A, E, R>(read: Effect.Effect<A, E, R>, isWanted: (value: A) => boolean) {
  /** Continue while the value is not yet the wanted one. */
  function isMissing(value: A) {
    return !isWanted(value);
  }

  return read.pipe(
    Effect.repeat({
      while: isMissing,
      schedule: Schedule.spaced(20),
    }),
    Effect.timeout("5 seconds"),
  );
}

/** Detect a handled entry by its state. */
function isHandled(state: string) {
  return state === "handled";
}

/** Detect an inbox whose entries are all handled. */
function isSettled(states: readonly string[]) {
  return states.every(isHandled);
}

/** Wait until a counter of the test shows the first call. */
function firstCall(count: () => number) {
  /** Detect exactly one call. */
  function isFirst(calls: number) {
    return calls === 1;
  }

  return eventually(Effect.sync(count), isFirst);
}

/** Wait until the log holds this many decisions, and receive them. */
function decisionsUntil(count: number) {
  /** Detect a log that is long enough. */
  function isComplete(rows: readonly unknown[]) {
    return rows.length >= count;
  }

  return eventually(decisions, isComplete);
}

/** Run a worker until every entry is handled, and end it with its scope. */
function drain({ connected }: World) {
  return Effect.scoped(
    Effect.gen(
      /** Start the worker, which drains at once. */
      function* drainOnce() {
        yield* serveTriggers(connected);

        yield* eventually(entryStates, isSettled);
      },
    ),
  );
}

/** Run a worker until the log holds this many decisions, for entries that stay open. */
function drainUntil({ connected }: World, count: number) {
  return Effect.scoped(
    Effect.gen(
      /** Start the worker and wait for its decisions. */
      function* drainOnce() {
        yield* serveTriggers(connected);

        return yield* decisionsUntil(count);
      },
    ),
  );
}

/** Run a worker that may not read the inbox, until one whole drain has ended. */
function drainRefused({ connected, present }: World) {
  const before = present.factReads;

  /** Read how often this worker asked for the access facts. */
  const asked = Effect.sync(
    /** Leave out the reads of an earlier worker. */
    function countReads() {
      return present.factReads - before;
    },
  );

  return Effect.scoped(
    Effect.gen(
      /** Wake the worker after its first question. The next drain asks again. */
      function* drainTwice() {
        const worker = yield* serveTriggers(connected);

        yield* eventually(asked, hasAsked);

        worker.wake();

        yield* eventually(asked, hasAskedAgain);
      },
    ),
  );
}

/** Detect the first question of a worker. */
function hasAsked(reads: number) {
  return reads >= 1;
}

/** Detect a second question, which comes only after the first drain ended. */
function hasAskedAgain(reads: number) {
  return reads >= 2;
}

/** Name the run that the issue rule has for one issue. */
function issueRun({ binding }: World, number = 7) {
  return triggerKey(owner.projectId, "issue-start", {
    apiRoot: binding.apiRoot,
    repositoryId: binding.repositoryId,
    object: `issue/${number}`,
  });
}

/** Expect the stored decision of one rule. */
function decision(
  ruleId: string | null,
  object: string | null,
  outcome: string,
  reason: string | null,
  runId: string | null = null,
) {
  return {
    rule_id: ruleId,
    object,
    outcome,
    reason,
    run_id: runId,
  };
}

/** Receive one request as the host recorded it. */
type HostRequest = ReturnType<World["server"]["requests"]>[number];

/** Take the method of one request. */
function methodOf({ method }: HostRequest) {
  return method;
}

/** Detect the read of an issue. */
function readsIssue({ path }: HostRequest) {
  return path.includes("/issues/");
}

/** Require that the host received reads only. */
function expectReadsOnly({ server }: World) {
  const methods = server.requests().map(methodOf);

  expect(new Set(methods)).toEqual(new Set(["GET"]));
}

/** Register the end-to-end tests of triggers. */
function testLocalTriggers({ database, connection }: DatabaseFixture) {
  /** Run one scenario against the database of the current test. */
  function run<A, E>(
    program: Effect.Effect<
      A,
      E,
      /** Access to the database of the test. */
      | SqlClient.SqlClient
      /** Lifetime of the servers, listeners and workers. */
      | Scope.Scope
    >,
  ) {
    return database().runPromise(Effect.scoped(program));
  }

  testStarts(database, run, connection);

  testRefresh(database, run);

  testRefusals(database, run);

  testAuthority(database, run);

  testOperations(database, run);

  testWorker(database, run);

  testClients(database, run);
}

/** Ask to evaluate one object of the sample repository. */
function refreshOf({ alias }: World, object: string) {
  return {
    payload: {
      schemaVersion: 1 as const,
      projectId: owner.projectId,
      repository: alias,
      object,
    },
  };
}

/** Read the decisions and evidence that the caller may see. */
function stateOf({ api }: World) {
  return api.triggerState({
    params: {
      projectId: owner.projectId,
    },
  });
}

/** Store the receipt of a published review request, which links the run to change 7. */
function linkChange({ binding }: World, runId: string) {
  const repository = {
    apiRoot: binding.apiRoot,
    repositoryId: binding.repositoryId,
  };

  const tips = {
    source: head,
    target: newerHead,
  };

  const receipt = decodeReviewReceipt({
    kind: "open",
    result: "published",
    reason: null,
    operationId: `OP-${runId}`,
    source: repository,
    destination: repository,
    approved: tips,
    effect: {
      effectId: "PR_7/7",
      revision: `${head}:${newerHead}`,
    },
    observed: {
      review: {
        id: "PR_7",
        number: 7,
        url: "https://git.example.test/owner/widgets/pull/7",
        state: "open",
        draft: false,
        sourceRef: "feature/x",
        targetRef: "main",
        head,
        version: "d".repeat(64),
      },
      tips,
      stale: [],
      others: [],
    },
  });

  return recordReview(
    {
      projectId: owner.projectId,
      actorId: owner.actorId,
      requestId: `REQUEST-review-${runId.slice(-16)}`,
      runId,
    },
    Result.getOrThrow(receipt),
  );
}

/** Start the run of issue 7 through the trigger and link change 7 to it. */
const startLinkedRun = Effect.fn(function* (world: World) {
  showIssue(world);

  yield* accept(world, "issue", "issue/7", "delivery-issue");

  yield* drain(world);

  const { runId } = issueRun(world);

  yield* linkChange(world, runId);

  return runId;
});

/** Receive the state that the API shows. */
type ShownState = Effect.Success<ReturnType<typeof stateOf>>;

/** Receive the stored evidence of one run. */
type ShownEvidence = ShownState["evidence"][number];

/** Take the head of one piece of evidence. */
function headOf({ head: stored }: ShownEvidence) {
  return stored;
}

/** Take the run of one piece of evidence. */
function runOf({ runId }: ShownEvidence) {
  return runId;
}

/** Take the rule and the result of one decision. */
function resultOf({ ruleId, result }: ShownState["decisions"][number]) {
  return [ruleId, result];
}

/** Cover the refresh of linked runs by the events of a change. */
function testRefresh(database: DatabaseFixture["database"], run: Run) {
  test.each(forms)(
    "records the new %s head for change, push and CI events without a new run",
    /** Publish, move the head and deliver each kind. */
    function refreshesLinkedRun(form) {
      return run(
        Effect.gen(
          /** Refresh the same run three times. */
          function* refreshRun() {
            const world = yield* openScenario(database, form);

            const runId = yield* startLinkedRun(world);

            const events = [
              ["change", "change/7", "change-refresh"],
              ["push", null, "push-refresh"],
              ["ci", "run/5001", "ci-refresh"],
            ] as const;

            for (const [index, [kind, object, ruleId]] of events.entries()) {
              const sha = String(index + 1).repeat(40);

              showChange(world, sha);

              yield* accept(world, kind, object, `delivery-${kind}`);

              yield* drain(world);

              const { evidence } = yield* stateOf(world);

              expect(evidence).toContainEqual(
                expect.objectContaining({
                  ruleId,
                  object: "change/7",
                  runId,
                  head: sha,
                }),
              );
            }

            expect(yield* runIds).toEqual([runId]);

            expectReadsOnly(world);
          },
        ),
      );
    },
  );

  test.each(forms)(
    "keeps the newer %s head when an older answer arrives late",
    /** Hold the first answer of the host until the second evaluation is stored. */
    function ignoresLateAnswer(form) {
      return run(
        Effect.gen(
          /** Overlap two evaluations of one change. */
          function* overlapReads() {
            const world = yield* openScenario(database, form);

            keepRules(world, "issue", "change");

            yield* startLinkedRun(world);

            const released = Promise.withResolvers<void>();

            let reads = 0;

            /** Hold only the first answer, which shows the older head. */
            async function answerChange() {
              reads += 1;

              if (reads > 1) {
                return changeAnswer(world, newerHead);
              }

              await released.promise;

              return changeAnswer(world, head);
            }

            world.server.answerLater(changeRoute(world), answerChange);

            /** Count the reads of the change. */
            function countReads() {
              return reads;
            }

            const older = yield* Effect.forkScoped(
              world.api.triggerRefresh(refreshOf(world, "change/7")),
            );

            yield* firstCall(countReads);

            yield* world.api.triggerRefresh(refreshOf(world, "change/7"));

            released.resolve();

            yield* Fiber.join(older);

            const { evidence } = yield* stateOf(world);

            expect(evidence.map(headOf)).toEqual([newerHead]);
          },
        ),
      );
    },
  );
}

/** Describe one object that the rules refuse. */
type Refusal = {
  /** Name the case in the test title. */
  readonly name: string;

  /** Supply the reason that is stored. */
  readonly reason: string;

  /** Supply the fields that differ from the eligible issue of this form. */
  readonly shown: (form: Form) => Readonly<Record<string, unknown>>;
};

/** List the refusals of an issue that the host alone decides. */
const issueRefusals: readonly Refusal[] = [
  {
    name: "a foreign account",
    reason: "actor",
    /** Name another author. */
    shown: (form) => {
      const account = {
        id: 9999,
      };

      return form === "github"
        ? {
            user: account,
          }
        : {
            author: account,
          };
    },
  },
  {
    name: "a closed issue",
    reason: "closed",
    /** Show the closed state. */
    shown: () => ({
      state: "closed",
    }),
  },
];

/** Connect a second repository that no rule names, and receive the world of its events. */
const addOtherRepository = Effect.fn(function* (world: World) {
  const otherForm = world.form === "github" ? "gitlab" : "github";

  const { alias } = otherForm === "github" ? firstSite : secondSite;

  const host = world.servers.host();

  const bindingFacts: OwnerFacts = {
    role: "implementer",
    readable: new Set([alias]),
    project: start.projectId,
  };

  /** Verify the second alias at its host. */
  function save() {
    return savedBinding(host, bindingFacts, {
      alias,
    });
  }

  const binding = yield* Effect.promise(save);

  const subscription: Subscription = subscriptionFor(otherForm, {
    projectId: owner.projectId,
    apiRoot: binding.apiRoot,
    repositoryId: binding.repositoryId,
  });

  const triggers = triggersOf(world);

  const site = {
    destination: binding,
    host,
    facts: Effect.succeed(readerFacts(alias)),
  };

  const connected: ClientSession = {
    ...world.connected,
    triggers: {
      ...triggers,
      sites: [...triggers.sites, controlledSite(site)],
      /** List the subscriptions of both repositories. */
      subscriptions: () => [world.subscription, subscription],
    },
  };

  return {
    ...world,
    connected,
    subscription,
  };
});

/** Keep only the rules of these events, so that an answer has one outcome for each of them. */
function keepRules({ present }: World, ...events: readonly EventKind[]) {
  /** Detect a rule of a wanted event. */
  function isKept({ event }: TriggerRule) {
    return events.includes(event);
  }

  present.rules = present.rules.filter(isKept);
}

/** Switch one rule off. */
function disable(rule: TriggerRule): TriggerRule {
  return {
    ...rule,
    enabled: false,
  };
}

/** Cover every object that must start and refresh nothing. */
function testRefusals(database: DatabaseFixture["database"], run: Run) {
  describe.each(forms)("refusals at %s", testRefusalsOf(database, run));
}

/** Drop the declaration that the test controls the host. */
function undeclaredSite({ destination, host, facts }: Site): Site {
  return {
    destination,
    host,
    facts,
  };
}

/** Prepare the refusals for one wire format. */
function testRefusalsOf(database: DatabaseFixture["database"], run: Run) {
  /** Register the refusals of this format. */
  return function registerRefusals(form: Form) {
    test(
      "asks nothing of a host whose reader nobody has proven",
      /** Drain without the declaration, then with it. */
      function needsProvenReader() {
        return run(
          Effect.gen(
            /** Compare the same event at both sites. */
            function* compareReaders() {
              const world = yield* openScenario(database, form);

              showIssue(world);

              const { sites } = triggersOf(world);

              const undeclared = withTriggers(world, {
                sites: sites.map(undeclaredSite),
              });

              yield* accept(world, "issue", "issue/7");

              yield* drain(undeclared);

              expect(yield* decisions).toEqual([
                decision("issue-start", "issue/7", "ignore", "unproven-reader"),
              ]);

              expect(world.server.requests().filter(readsIssue)).toEqual([]);

              expect(yield* runIds).toEqual([]);

              yield* accept(world, "issue", "issue/7", "delivery-declared");

              yield* drain(world);

              expect(yield* runIds).toEqual([issueRun(world).runId]);
            },
          ),
        );
      },
    );

    test.each(issueRefusals)(
      "stores why $name starts nothing",
      /** Refuse issue 8, then start the eligible issue 7. */
      function storesReason({ reason, shown }) {
        return run(
          Effect.gen(
            /** Compare the refused and the eligible issue. */
            function* refuseIssue() {
              const world = yield* openScenario(database, form);

              showIssue(world, 8, shown(form));

              yield* accept(world, "issue", "issue/8", "delivery-8");

              yield* drain(world);

              expect(yield* runIds).toEqual([]);

              expect(yield* decisions).toEqual([
                decision("issue-start", "issue/8", "ignore", reason),
              ]);

              expect(yield* entryStates).toEqual(["handled"]);

              showIssue(world);

              yield* accept(world, "issue", "issue/7", "delivery-7");

              yield* drain(world);

              expect(yield* runIds).toEqual([issueRun(world).runId]);
            },
          ),
        );
      },
    );

    test(
      "refreshes nothing for a fork, an unlinked change or a disabled rule",
      /** Refuse three times, then refresh the same change. */
      function refusesRefresh() {
        return run(
          Effect.gen(
            /** Change one condition at a time. */
            function* refuseChange() {
              const world = yield* openScenario(database, form);

              keepRules(world, "issue", "change");

              showChange(world, head);

              const request = refreshOf(world, "change/7");

              const unlinked = yield* world.api.triggerRefresh(request);

              const runId = yield* startLinkedRun(world);

              world.server.answer(changeRoute(world), changeAnswer(world, head, 999));

              const fork = yield* world.api.triggerRefresh(request);

              showChange(world, head);

              const enabled = world.present.rules;

              world.present.rules = enabled.map(disable);

              const disabled = yield* world.api.triggerRefresh(request);

              world.present.rules = enabled;

              const accepted = yield* world.api.triggerRefresh(request);

              /** Expect the answer of the change rule. */
              function answered(
                result: string,
                reason: string | null,
                ids: readonly string[] = [],
              ) {
                return {
                  outcomes: [
                    {
                      ruleId: "change-refresh",
                      result,
                      reason,
                      runIds: ids,
                      changed: ids.length > 0,
                    },
                  ],
                };
              }

              expect([unlinked, fork, disabled, accepted]).toEqual([
                answered("ignore", "unlinked"),
                answered("ignore", "untrusted-fork"),
                answered("ignore", "disabled"),
                answered("refresh", null, [runId]),
              ]);
            },
          ),
        );
      },
    );

    test(
      "starts nothing for an event of another repository with the same number",
      /** Deliver for a second connected repository, then for the one of the rules. */
      function ignoresOtherRepository() {
        return run(
          Effect.gen(
            /** Compare two subscriptions. */
            function* deliverTwice() {
              const world = yield* openScenario(database, form);

              showIssue(world);

              const second = yield* addOtherRepository(world);

              yield* accept(second, "issue", "issue/7", "delivery-foreign");

              yield* drain(second);

              expect(yield* runIds).toEqual([]);

              expect(yield* decisions).toEqual([decision(null, "issue/7", "ignore", "no-rule")]);

              yield* accept(world, "issue", "issue/7", "delivery-own");

              yield* drain(second);

              expect(yield* runIds).toEqual([issueRun(world).runId]);
            },
          ),
        );
      },
    );

    test(
      "starts nothing for what Tessera wrote itself",
      /** Show a marked issue of the account of Tessera. */
      function ignoresOwnEffects() {
        return run(
          Effect.gen(
            /** Deliver the own issue, then a comment on a started issue. */
            function* deliverOwn() {
              const world = yield* openScenario(database, form);

              const principal = {
                id: Number(world.binding.principalId),
              };

              const body = markBody("Report", "OPERATION-own");

              /** Permit the account of Tessera too, so that only the mark can refuse. */
              function permitOwn(rule: TriggerRule): TriggerRule {
                return {
                  ...rule,
                  initiators: [author, world.binding.principalId],
                };
              }

              world.present.rules = world.present.rules.map(permitOwn);

              showIssue(
                world,
                8,
                form === "github"
                  ? {
                      user: principal,
                      body,
                    }
                  : {
                      author: principal,
                      description: body,
                    },
              );

              yield* accept(world, "issue", "issue/8", "delivery-own");

              yield* drain(world);

              expect(yield* runIds).toEqual([]);

              expect(yield* decisions).toEqual([
                decision("issue-start", "issue/8", "ignore", "own"),
              ]);

              showIssue(world);

              yield* accept(world, "issue", "issue/7", "delivery-7");

              yield* drain(world);

              // A comment reaches the inbox as one more event of its issue.
              yield* accept(world, "issue", "issue/7", "delivery-comment", "created");

              yield* drain(world);

              expect(yield* runIds).toEqual([issueRun(world).runId]);

              expect(yield* decisions).toHaveLength(2);
            },
          ),
        );
      },
    );
  };
}

/** Name one permission that a case withdraws and returns. */
type Withdrawal = {
  /** Name the permission in the test title. */
  readonly name: string;

  /** Take the permission away. */
  readonly withdraw: (world: World) => void;

  /** Give the permission back. */
  readonly restore: (world: World) => void;
};

/** List every permission that only a start needs. The inbox itself needs `repository.read`. */
const withdrawals: readonly Withdrawal[] = [
  {
    name: "the guided host grant to start",
    /** Refuse a start. */
    withdraw: ({ present }) => {
      present.startable = false;
    },
    /** Permit a start again. */
    restore: ({ present }) => {
      present.startable = true;
    },
  },
  {
    name: "the task",
    /** Refuse the task. */
    withdraw: ({ present }) => {
      present.taskPermitted = false;
    },
    /** Permit the task again. */
    restore: ({ present }) => {
      present.taskPermitted = true;
    },
  },
];

/** Cover the present permissions of every start. */
function testAuthority(database: DatabaseFixture["database"], run: Run) {
  test.each(withdrawals)(
    "keeps the entry open without $name and starts after its return",
    /** Withdraw one permission, then give it back and wake the worker once. */
    function needsPermission({ withdraw, restore }) {
      return run(
        Effect.gen(
          /** Run one worker across both states. */
          function* withdrawAndRestore() {
            const world = yield* openScenario(database);

            showIssue(world);

            withdraw(world);

            yield* accept(world, "issue", "issue/7");

            const worker = yield* serveTriggers(world.connected);

            yield* decisionsUntil(1);

            expect(yield* decisions).toEqual([
              decision("issue-start", "issue/7", "defer", "denied"),
            ]);

            expect(yield* runIds).toEqual([]);

            expect(yield* entryStates).toEqual(["accepted"]);

            restore(world);

            worker.wake();

            yield* eventually(entryStates, isSettled);

            expect(yield* runIds).toEqual([issueRun(world).runId]);
          },
        ),
      );
    },
  );

  test(
    "leaves the inbox unread without repository.read and starts after its return",
    /** Drain without the grant, which leaves no decision, then with it. */
    function needsReadGrant() {
      return run(
        Effect.gen(
          /** Withdraw the grant from the whole inbox, then give it back. */
          function* withdrawRead() {
            const world = yield* openScenario(database);

            showIssue(world);

            world.present.readable = false;

            yield* accept(world, "issue", "issue/7");

            yield* drainRefused(world);

            expect(world.server.requests().filter(readsIssue)).toEqual([]);

            expect(yield* decisions).toEqual([]);

            expect(yield* entryStates).toEqual(["accepted"]);

            expect(yield* runIds).toEqual([]);

            world.present.readable = true;

            yield* drain(world);

            expect(yield* runIds).toEqual([issueRun(world).runId]);
          },
        ),
      );
    },
  );

  test(
    "starts nothing without the command grant of the session",
    /** The withdrawn grant cannot return, so a second session with the grant drains next. */
    function needsSessionGrant() {
      return run(
        Effect.gen(
          /** Drain without the grant, then with it. */
          function* withdrawGrant() {
            const world = yield* openScenario(database);

            showIssue(world);

            world.grant.revoke();

            yield* accept(world, "issue", "issue/7");

            const rows = yield* drainUntil(world, 1);

            expect(rows).toEqual([decision("issue-start", "issue/7", "defer", "denied")]);

            expect(yield* runIds).toEqual([]);

            expect(yield* entryStates).toEqual(["accepted"]);

            yield* drain({
              ...world,
              connected: {
                ...world.connected,
                allow: sessionGrant().allow,
              },
            });

            expect(yield* runIds).toEqual([issueRun(world).runId]);
          },
        ),
      );
    },
  );

  test(
    "starts nothing for a project or a role other than that of the session",
    /** Report foreign facts, then those of the session. */
    function needsOwnFacts() {
      return run(
        Effect.gen(
          /** Change one part of the facts at a time. */
          function* refuseFacts() {
            const world = yield* openScenario(database);

            showIssue(world);

            const triggers = triggersOf(world);

            /** Change the facts that the session reports. */
            function reporting(changes: Readonly<Record<string, unknown>>) {
              /** Replace a part of the present facts. */
              function change(present: unknown) {
                return Object.assign({}, present, changes);
              }

              /** Let one repository report the changed facts. */
              function withChange(site: Site): Site {
                return {
                  ...site,
                  facts: Effect.map(site.facts, change),
                };
              }

              return withTriggers(world, {
                sites: triggers.sites.map(withChange),
              });
            }

            yield* accept(world, "issue", "issue/7");

            yield* drainRefused(
              reporting({
                projectId: "PROJECT-other",
              }),
            );

            yield* drainRefused(
              reporting({
                lineage: [],
              }),
            );

            expect(world.server.requests().filter(readsIssue)).toEqual([]);

            expect(yield* decisions).toEqual([]);

            expect(yield* entryStates).toEqual(["accepted"]);

            expect(yield* runIds).toEqual([]);

            yield* drain(world);

            expect(yield* runIds).toEqual([issueRun(world).runId]);
          },
        ),
      );
    },
  );
}

/** Read every denial of the audit. */
const denials = Effect.gen(
  /** Query the refused entries. */
  function* readDenials() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select action from tessera_audit where result = 'denied'`;
  },
);

/** Require the public error of a call. */
function expectRefused(outcome: unknown, tag: string) {
  expect(outcome).toMatchObject({
    failure: {
      _tag: tag,
    },
  });
}

/** Cover the two operations of the API. */
function testOperations(database: DatabaseFixture["database"], run: Run) {
  test.each(forms)(
    "starts and refreshes at %s by the key of the entry and shows the newest first",
    /** Ask through the API first, then deliver the same event. */
    function sharesKey(form) {
      return run(
        Effect.gen(
          /** Start by request, refresh by request and read the state. */
          function* useOperations() {
            const world = yield* openScenario(database, form);

            keepRules(world, "issue", "change");

            showIssue(world);

            const { runId } = issueRun(world);

            const started = yield* world.api.triggerRefresh(refreshOf(world, "issue/7"));

            expect(started).toEqual({
              outcomes: [
                {
                  ruleId: "issue-start",
                  result: "start",
                  reason: null,
                  runIds: [runId],
                  changed: true,
                },
              ],
            });

            yield* accept(world, "issue", "issue/7");

            yield* drain(world);

            expect(yield* runIds).toEqual([runId]);

            yield* linkChange(world, runId);

            showChange(world, head);

            yield* world.api.triggerRefresh(refreshOf(world, "change/7"));

            const state = yield* stateOf(world);

            expect(state.decisions.map(resultOf)).toEqual([
              ["change-refresh", "refresh"],
              ["issue-start", "start"],
            ]);

            expect(state.evidence).toMatchObject([
              {
                ruleId: "change-refresh",
                repository: world.alias,
                object: "change/7",
                runId,
                head,
                runs: [],
              },
            ]);

            const written = JSON.stringify([state, yield* decisions]);

            expect(written).not.toContain(hostText);

            expect(written).not.toContain(world.server.apiRoot);
          },
        ),
      );
    },
  );

  test(
    "hides a run whose status the caller may not read and does not refresh it",
    /** Link two runs to one change and hide one. */
    function hidesRun() {
      return run(
        Effect.gen(
          /** Compare the hidden and the readable run. */
          function* hideOneRun() {
            const world = yield* openScenario(database);

            keepRules(world, "issue", "change");

            const shown = yield* startLinkedRun(world);

            showIssue(world, 8);

            yield* world.api.triggerRefresh(refreshOf(world, "issue/8"));

            const hidden = issueRun(world, 8).runId;

            yield* linkChange(world, hidden);

            const restricted: ClientSession = {
              ...world.connected,
              /** Refuse only the status of the hidden run. */
              allow: (resource) =>
                resource.operation !== "status" || resource.input.runId !== hidden,
            };

            const api = yield* listen(restricted);

            showChange(world, head);

            yield* api.triggerRefresh(refreshOf(world, "change/7"));

            const state = yield* api.triggerState({
              params: {
                projectId: owner.projectId,
              },
            });

            expect(state.evidence.map(runOf)).toEqual([shown]);

            expect(JSON.stringify(state)).not.toContain(hidden);

            const full = yield* stateOf(world);

            expect(full.evidence.map(runOf)).toEqual([shown]);
          },
        ),
      );
    },
  );

  test(
    "refuses a session without triggers, an unknown alias, a missing grant and a bad object",
    /** Make each refused call beside the same call that succeeds. */
    function refusesCalls() {
      return run(
        Effect.gen(
          /** Compare the public errors. */
          function* refuseCalls() {
            const world = yield* openScenario(database);

            showIssue(world);

            const request = refreshOf(world, "issue/7");

            const bare = yield* listen({
              ...world.session,
              allow: world.grant.allow,
            });

            expectRefused(yield* Effect.result(bare.triggerRefresh(request)), "NotFound");

            const unknown = {
              payload: {
                ...request.payload,
                repository: "unknown-alias",
              },
            };

            expectRefused(yield* Effect.result(world.api.triggerRefresh(unknown)), "NotFound");

            expect(yield* denials).toHaveLength(2);

            const { origin, token } = world.api.server;

            /** Send a malformed object past the typed client, which would refuse to encode it. */
            function sendMalformed() {
              return fetch(`${origin}/v1/triggers/refresh`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${Redacted.value(token)}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(refreshOf(world, "issue/07x").payload),
              });
            }

            const malformed = yield* Effect.promise(sendMalformed);

            expect(malformed.status).toBe(400);

            expect(world.server.requests().filter(readsIssue)).toEqual([]);

            expect(Result.isSuccess(yield* Effect.result(world.api.triggerRefresh(request)))).toBe(
              true,
            );

            world.grant.revoke();

            expectRefused(yield* Effect.result(world.api.triggerRefresh(request)), "Forbidden");

            expectRefused(yield* Effect.result(stateOf(world)), "Forbidden");
          },
        ),
      );
    },
  );
}

/** Cover the lifetime of the worker. */
function testWorker(database: DatabaseFixture["database"], run: Run) {
  test(
    "drains at start, joins ten wakes into one more drain and ends with its scope",
    /** Hold the host during the first drain. */
    function joinsWakes() {
      return run(
        Effect.gen(
          /** Count the drains by the reads of the rules. */
          function* countDrains() {
            const world = yield* openScenario(database);

            const gate = Promise.withResolvers<void>();

            let reads = 0;

            const repository = routes.github.repository(samplePath);

            showIssue(world);

            /** Hold the first answer until the wakes are sent. */
            async function answerIssue() {
              reads += 1;

              await gate.promise;

              return success({
                number: 7,
                state: "closed",
                user: {
                  id: Number(author),
                },
                body: null,
                repository_url: world.server.apiRoot + repository,
              });
            }

            world.server.answerLater(`${repository}/issues/7`, answerIssue);

            /** Count the reads of the issue. */
            function countReads() {
              return reads;
            }

            const { rules } = triggersOf(world);

            let asked = 0;

            /** Count how often the first worker reads its rules. */
            function countedRules() {
              asked += 1;

              return rules();
            }

            const first = withTriggers(world, {
              rules: countedRules,
            });

            yield* accept(world, "issue", "issue/7", "delivery-first");

            const worker = yield* Effect.gen(
              /** Keep the worker in a scope of its own. */
              function* startWorker() {
                const started = yield* serveTriggers(first.connected);

                yield* firstCall(countReads);

                yield* accept(world, "issue", "issue/7", "delivery-second", "edited");

                for (let index = 0; index < 10; index += 1) {
                  started.wake();
                }

                gate.resolve();

                yield* eventually(entryStates, isSettled);

                return started;
              },
            ).pipe(Effect.scoped);

            expect(reads).toBe(2);

            const askedAtEnd = asked;

            yield* accept(world, "issue", "issue/7", "delivery-third", "closed");

            worker.wake();

            // The first worker ended with its scope. Were it alive, it would read its rules before
            // the second worker, which starts later, settles the entry.
            yield* drain(world);

            expect(asked).toBe(askedAtEnd);

            expect(reads).toBe(3);
          },
        ),
      );
    },
  );

  test(
    "continues after a drain that failed",
    /** Let the first read of the rules die. */
    function survivesFailure() {
      return run(
        Effect.gen(
          /** Fail once, then wake. */
          function* failOnce() {
            const world = yield* openScenario(database);

            showIssue(world);

            let failures = 0;

            const { rules } = triggersOf(world);

            /** Throw for the first drain only. */
            function failingRules() {
              if (failures === 0) {
                failures += 1;

                throw Error("The rules are unavailable");
              }

              return rules();
            }

            yield* accept(world, "issue", "issue/7");

            /** Count the drains that failed. */
            function countFailures() {
              return failures;
            }

            const failing = withTriggers(world, {
              rules: failingRules,
            });

            const worker = yield* serveTriggers(failing.connected);

            yield* firstCall(countFailures);

            worker.wake();

            yield* eventually(entryStates, isSettled);

            expect(yield* runIds).toEqual([issueRun(world).runId]);
          },
        ),
      );
    },
  );
}

/** Run a scenario with the lifetime and the database of one test. */
type Run = <A, E>(
  program: Effect.Effect<
    A,
    E,
    /** Access to the database of the test. */
    | SqlClient.SqlClient
    /** Lifetime of the servers, listeners and workers. */
    | Scope.Scope
  >,
) => Promise<A>;

/** Cover the start of a run and the repeats of its event. */
function testStarts(
  database: DatabaseFixture["database"],
  run: Run,
  connection: DatabaseFixture["connection"],
) {
  test.each(forms)(
    "starts one run that waits for approval for an accepted %s issue",
    /** Accept, drain and approve. */
    function startsOneRun(form) {
      return run(
        Effect.gen(
          /** Follow the event up to the approval. */
          function* followEvent() {
            const world = yield* openScenario(database, form);

            showIssue(world);

            yield* accept(world, "issue", "issue/7");

            yield* drain(world);

            const { runId, executionId } = issueRun(world);

            expect(yield* runIds).toEqual([runId]);

            expect(yield* entryStates).toEqual(["handled"]);

            expect(yield* decisions).toEqual([
              decision("issue-start", "issue/7", "start", null, runId),
            ]);

            const { ticket } = yield* world.api.plan({
              params: S.decodeUnknownSync(Key)({
                projectId: owner.projectId,
                runId,
                executionId,
              }),
            });

            const approver = yield* approverSession();

            const reviewer = yield* listen({
              ...approver,
              guided: {
                ...approver.guided,
                issues: sampleIssues,
              },
            });

            const approval = yield* Effect.result(
              reviewer.decide({
                payload: answer(ticket, "approve"),
              }),
            );

            expect(Result.isSuccess(approval)).toBe(true);

            const sql = yield* SqlClient.SqlClient;

            const commands = yield* sql`select count(*)::int as count
              from tessera_client_commands where request_id = ${issueRun(world).requestId}`;

            expect(commands).toEqual([
              {
                count: 1,
              },
            ]);

            expectReadsOnly(world);
          },
        ),
      );
    },
  );

  test.each(forms)(
    "keeps one run and one receipt for a repeated %s event",
    /** Repeat the event in every way. */
    function keepsOneRun(form) {
      return run(
        Effect.gen(
          /** Start and repeat. */
          function* repeatEvent() {
            const world = yield* openScenario(database, form);

            showIssue(world);

            yield* accept(world, "issue", "issue/7");

            yield* drain(world);

            const { runId } = issueRun(world);

            // The same content under another delivery ID, then an edit of the issue.
            yield* accept(world, "issue", "issue/7", "delivery-2");

            yield* accept(world, "issue", "issue/7", "delivery-3", "edited");

            yield* drain(world);

            const refreshed = yield* world.api.triggerRefresh({
              payload: {
                schemaVersion: 1,
                projectId: owner.projectId,
                repository: world.alias,
                object: "issue/7",
              },
            });

            expect(refreshed).toEqual({
              outcomes: [
                {
                  ruleId: "issue-start",
                  result: "start",
                  reason: null,
                  runIds: [runId],
                  changed: false,
                },
              ],
            });

            yield* accept(world, "issue", "issue/7", "delivery-4", "reopened");

            // A second worker on a new connection stands for a process that started again.
            yield* drain(world).pipe(
              Effect.provide(
                PgClient.layer({
                  url: connection(),
                }),
              ),
            );

            expect(yield* runIds).toEqual([runId]);

            expect(yield* decisions).toEqual([
              decision("issue-start", "issue/7", "start", null, runId),
            ]);

            const sql = yield* SqlClient.SqlClient;

            const receipts = yield* sql`select count(*)::int as count from tessera_client_commands`;

            expect(receipts).toEqual([
              {
                count: 1,
              },
            ]);
          },
        ),
      );
    },
  );
}

/** Run one command, require a clean success and take the one value that it printed. */
const expectPrinted = Effect.fn(
  /** Read the whole output before the exit is compared. */
  function* runSoundCommand(server: Connection, args: string[]) {
    const child = yield* terminal(server, args);

    const printed = yield* child.next;

    const observed = {
      rest: yield* child.remaining,
      exit: yield* child.exit,
    };

    expect(observed).toEqual({
      rest: [],
      exit: {
        code: 0,
        signal: null,
        stderr: "",
      },
    });

    return printed;
  },
);

/** Require that a command ends like a mistaken `ci` command: exit 2, the category and no output. */
const expectRejected = Effect.fn(
  /** Wait for the end of the command without expecting an answer. */
  function* runMistakenCommand(server: Connection, args: string[]) {
    const child = yield* terminal(server, args);

    const observed = {
      args,
      output: yield* child.remaining,
      exit: yield* child.exit,
    };

    expect(observed).toEqual({
      args,
      output: [],
      exit: {
        code: 2,
        signal: null,
        stderr: '{"error":"invalid"}\n',
      },
    });
  },
);

/** Name the command that lists the decisions of the project. */
function listLine() {
  return ["trigger", "list", "--project", owner.projectId];
}

/** Name the command that judges one object of the sample repository. */
function refreshLine({ alias }: World, object: string) {
  return [
    "trigger",
    "refresh",
    "--project",
    owner.projectId,
    "--repository",
    alias,
    "--object",
    object,
  ];
}

/** Expect the report of a refresh that asked exactly one rule. */
function singleOutcome(
  ruleId: string,
  result: string,
  reason: string | null,
  ids: readonly string[] = [],
  changed = false,
) {
  return {
    outcomes: [
      {
        ruleId,
        result,
        reason,
        runIds: ids,
        changed,
      },
    ],
  };
}

/** Require a successful tool reply that holds the value in both of its forms. */
function expectToolValue(observed: unknown, value: unknown) {
  expect(observed).toEqual({
    structuredContent: value,
    content: [
      {
        type: "text",
        text: JSON.stringify(value),
      },
    ],
    isError: false,
  });
}

/** Require that the adapter ended without a diagnostic or a further frame. */
function expectCleanExit(observed: unknown) {
  expect(observed).toEqual({
    code: 0,
    signal: null,
    diagnostics: "",
    extra: [],
  });
}

/** Name the arguments of an MCP refresh, which leaves the project to the session. */
function refreshArguments({ alias }: World, object: string) {
  return {
    repository: alias,
    object,
  };
}

/** Open an endpoint that only counts requests, to show whether a command reached the network. */
const countingEndpoint = Effect.fn(
  /** Listen on the loopback address until the scope ends. */
  function* openCounter(token: Connection["token"]) {
    let received = 0;

    const endpoint = createServer(
      /** Count the request and refuse it. */
      function countRequest(_incoming, outgoing) {
        received += 1;

        outgoing.writeHead(503).end();
      },
    );

    /** Wait until the endpoint has its port. */
    async function startListening() {
      endpoint.listen(0, "127.0.0.1");

      await once(endpoint, "listening");
    }

    /** Close the endpoint together with its connections. */
    function stopListening() {
      return Effect.sync(
        /** Refuse new connections and drop the open ones. */
        function closeAll() {
          endpoint.close();

          endpoint.closeAllConnections();
        },
      );
    }

    yield* Effect.acquireRelease(Effect.promise(startListening), stopListening);

    const connection: Connection = {
      origin: `http://127.0.0.1:${tcpPort(endpoint.address())}`,
      token,
    };

    /** Read how many requests arrived. */
    function count() {
      return received;
    }

    return {
      connection,
      count,
    };
  },
);

/** List command lines with one mistake each, which the client alone can find. */
function mistakenLines({ alias }: World) {
  const project = ["--project", owner.projectId];

  const repository = ["--repository", alias];

  const object = ["--object", "issue/7"];

  const refresh = ["trigger", "refresh"];

  const list = ["trigger", "list"];

  const sound = [...refresh, ...project, ...repository, ...object];

  return [
    [...refresh, ...project, ...repository, "--object", "issue/07"],
    [...refresh, ...project, ...repository, "--object", "run/5001"],
    [...refresh, ...repository, ...object],
    [...refresh, ...project, ...object],
    [...refresh, ...project, ...repository],
    [...sound, "--rule", "issue-start"],
    list,
    [...list, ...project, ...repository],
  ];
}

/** Cover the trigger commands of the CLI and the trigger tools of MCP. */
function testClients(database: DatabaseFixture["database"], run: Run) {
  test("prints through the CLI what the trigger operations answer", printsOperations, 30_000);

  test("asks through the CLI the rules that fit the object", asksFittingRules, 30_000);

  test("sends nothing for a mistaken trigger command", sendsNoMistake, 60_000);

  test("keeps one run for a refresh through MCP and through the CLI", sharesOneRun, 30_000);

  test("takes the project of an MCP trigger call from the session", usesSessionProject, 30_000);

  /** Compare a start, a refusal and the state with the answers of the API. */
  function printsOperations() {
    return run(
      Effect.gen(
        /** Refresh an eligible and a closed issue, then list. */
        function* printAnswers() {
          const world = yield* openScenario(database);

          const { server } = world.api;

          keepRules(world, "issue", "change");

          showIssue(world);

          const { runId } = issueRun(world);

          const started = yield* expectPrinted(server, refreshLine(world, "issue/7"));

          expect(started).toEqual(singleOutcome("issue-start", "start", null, [runId], true));

          showIssue(world, 8, {
            state: "closed",
          });

          const refused = yield* expectPrinted(server, refreshLine(world, "issue/8"));

          expect(refused).toEqual(singleOutcome("issue-start", "ignore", "closed"));

          yield* linkChange(world, runId);

          showChange(world, head);

          yield* world.api.triggerRefresh(refreshOf(world, "change/7"));

          const state = yield* stateOf(world);

          expect(state.evidence).toHaveLength(1);

          expect(yield* expectPrinted(server, listLine())).toEqual(state);
        },
      ),
    );
  }

  /** Refresh a change and an issue while all four rules are active. */
  function asksFittingRules() {
    return run(
      Effect.gen(
        /** Compare the rules of the two kinds of object. */
        function* compareKinds() {
          const world = yield* openScenario(database);

          const { server } = world.api;

          const runId = yield* startLinkedRun(world);

          showChange(world, head);

          /** Expect the refresh of the linked run by one rule. */
          function refreshedBy(ruleId: string) {
            return expect.objectContaining({
              ruleId,
              result: "refresh",
              reason: null,
              runIds: [runId],
            });
          }

          const change = yield* expectPrinted(server, refreshLine(world, "change/7"));

          expect(change).toEqual({
            outcomes: ["change-refresh", "push-refresh", "ci-refresh"].map(refreshedBy),
          });

          const issue = yield* expectPrinted(server, refreshLine(world, "issue/7"));

          expect(issue).toEqual(singleOutcome("issue-start", "start", null, [runId]));
        },
      ),
    );
  }

  /** Run every mistake against a counter, then show that a sound line reaches it. */
  function sendsNoMistake() {
    return run(
      Effect.gen(
        /** Compare the mistaken and the sound command lines. */
        function* refuseMistakes() {
          const world = yield* openScenario(database);

          const counter = yield* countingEndpoint(world.api.server.token);

          /** Require that the client refuses one line. */
          function refuse(args: string[]) {
            return expectRejected(counter.connection, args);
          }

          yield* Effect.forEach(mistakenLines(world), refuse, {
            concurrency: 4,
          });

          expect(counter.count()).toBe(0);

          const sound = yield* terminal(counter.connection, refreshLine(world, "issue/7"));

          yield* sound.exit;

          expect(counter.count()).toBe(1);

          showIssue(world);

          yield* expectPrinted(world.api.server, refreshLine(world, "issue/7"));

          yield* expectPrinted(world.api.server, listLine());
        },
      ),
    );
  }

  /** Start through MCP, then repeat through the CLI. */
  function sharesOneRun() {
    return run(
      Effect.gen(
        /** Ask two clients about the same issue. */
        function* refreshTwice() {
          const world = yield* openScenario(database);

          const { server } = world.api;

          showIssue(world);

          const { runId } = issueRun(world);

          const child = yield* connect(server, {
            ...owner,
            tools: ["triggerRefresh"],
          });

          const first = yield* child.call(1, "triggerRefresh", refreshArguments(world, "issue/7"));

          expectToolValue(first.result, singleOutcome("issue-start", "start", null, [runId], true));

          const second = yield* expectPrinted(server, refreshLine(world, "issue/7"));

          expect(second).toEqual(singleOutcome("issue-start", "start", null, [runId]));

          expect(yield* runIds).toEqual([runId]);

          const sql = yield* SqlClient.SqlClient;

          const receipts = yield* sql`select count(*)::int as count from tessera_client_commands`;

          expect(receipts).toEqual([
            {
              count: 1,
            },
          ]);

          expectCleanExit(yield* child.finish);
        },
      ),
    );
  }

  /** Call both tools without a project and compare them with the API of the session. */
  function usesSessionProject() {
    return run(
      Effect.gen(
        /** Refresh, then read the state. */
        function* callWithoutProject() {
          const world = yield* openScenario(database);

          showIssue(world);

          const { runId } = issueRun(world);

          const child = yield* connect(world.api.server, {
            ...owner,
            tools: ["triggerState", "triggerRefresh"],
          });

          const refreshed = yield* child.call(
            1,
            "triggerRefresh",
            refreshArguments(world, "issue/7"),
          );

          expectToolValue(
            refreshed.result,
            singleOutcome("issue-start", "start", null, [runId], true),
          );

          const listed = yield* child.call(2, "triggerState", {});

          const state = yield* stateOf(world);

          expect(state.decisions).toHaveLength(1);

          expectToolValue(listed.result, state);

          expectCleanExit(yield* child.finish);
        },
      ),
    );
  }
}

postgresSuite("triggers of a connected session", testLocalTriggers);
