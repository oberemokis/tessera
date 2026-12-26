import { expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Queue, Result } from "effect";
import { TestClock } from "effect/testing";
import type { RepositoryMapping } from "../core/repository.ts";
import type { GatePolicy } from "../evaluation/change-gate.ts";
import { inspectHostBudget } from "../orchestration/preflight.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  accounts,
  apps,
  changeIdentities,
  changeReference,
  changeRoutes,
  changeServers,
  checkBody,
  commits,
  logSecretMarker,
  moment,
  otherBranch,
  refusal,
  revisionReference,
  sourceBranch,
  targetBranch,
  workflow,
  workflowBlobs,
  type ChangeServers,
  type ServedRequest,
} from "./change-inspection-fixture.ts";
import { inspectChange, type InspectionRequest } from "./change-inspection.ts";
import {
  decodeChangeObservation,
  observeChange,
  releaseObservation,
  type ChangeObservation,
  type ObservationRules,
  type ObservationStep,
} from "./change-observation.ts";
import { githubChanges } from "./github-changes.ts";
import { firstSite, sampleNumber } from "./repository-host-fixture.ts";
import { lookupRepository, repositoryMeasures, type RepositoryHost } from "./repository-host.ts";

const stage = "STAGE-review";

const hour = 3_600_000;

const policy: GatePolicy = {
  candidate: {
    kind: "head",
  },
  checks: [
    {
      kind: "check",
      appId: String(apps.actions.id),
      name: "test",
      workflow: {
        path: workflow.path,
        event: workflow.event,
      },
    },
    {
      kind: "check",
      appId: String(apps.scanner.id),
      name: "scan",
    },
    {
      kind: "status",
      context: "deploy/preview",
      creatorId: String(accounts.automation.id),
    },
  ],
};

/** Turn a scenario into a test body with fresh servers that close when it ends. */
function onServers<E>(scenario: (servers: ChangeServers) => Effect.Effect<void, E>) {
  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(changeServers(), scenario));
  };
}

/** Grant one actor of one project the read of the sample repository. */
function grantedFacts() {
  const context = {
    actorId: "ACTOR-owner",
    projectId: "PROJECT-a",
    stageId: stage,
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId: "PROJECT-a",
      target: firstSite.alias,
    },
    action: "repository.read",
    lineage: [
      {
        ...context,
        target: firstSite.alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  };
}

/** Ask as the owner of the project about the change of the sample. */
function caller(): InspectionRequest {
  return {
    actorId: "ACTOR-owner",
    projectId: "PROJECT-a",
    facts: Effect.succeed(grantedFacts()),
    stage,
    reference: changeReference,
    required: [],
    optional: [],
  };
}

/** Ask with a grant that was withdrawn. */
function withdrawn(): InspectionRequest {
  return {
    ...caller(),
    facts: Effect.fail(
      new AccessDenied({
        reason: "grant",
      }),
    ),
  };
}

/** Name the awaited target branch of a saved target. A revision has none. */
function awaitedBranch({ object }: ChangeObservation["saved"]) {
  return object ? targetBranch : null;
}

/** Start a wait for the head of the sample, before its first poll. */
function started(
  servers: ChangeServers,
  changes: Partial<ChangeObservation> = {},
  request: InspectionRequest = caller(),
) {
  return Effect.map(
    lookupRepository(servers.host(), request),
    /** Build the first record as a caller does. */
    function firstObservation(saved): ChangeObservation {
      return {
        version: 1,
        saved,
        head: commits.head,
        targetBranch: awaitedBranch(saved),
        deadline: hour,
        polls: 0,
        last: null,
        notBefore: 0,
        ...changes,
      };
    },
  );
}

/** Store an inspection in a wait without the function under test. */
function inspectedWait(servers: ChangeServers) {
  return Effect.gen(
    /** Collect the record that a finished poll would store. */
    function* storeInspection() {
      const observation = yield* started(servers, {
        polls: 1,
      });

      const reading = yield* inspectChange(
        servers.host(),
        githubChanges(servers.instance),
        caller(),
      );

      return {
        ...observation,
        last: reading.value,
      };
    },
  );
}

/** Receive what the trusted rules say the wait is about. */
type Subject = ObservationRules["subject"];

/** Await the head of the change of the sample on its target branch. */
function sampleSubject(): Subject {
  return {
    alias: firstSite.alias,
    change: sampleNumber,
    head: commits.head,
    targetBranch,
  };
}

/** Await the head of the sample as a revision, which has no change and no target branch. */
function revisionSubject(): Subject {
  return {
    ...sampleSubject(),
    change: null,
    targetBranch: null,
  };
}

/** Bound a wait in time and in the requests of all its polls. */
type Limits = {
  /** Supply the longest time that a stored time can lie ahead, in milliseconds. */
  readonly waitLimit: number;

  /** Supply the number of requests that all polls of one wait can send. */
  readonly callLimit: number;
};

/** Stay above every time and request count of a case that does not test a limit. */
const generous: Limits = {
  waitLimit: 24 * hour,
  callLimit: 10_000,
};

/** Take one step of a stored wait. */
function step(
  servers: ChangeServers,
  observation: unknown,
  request: InspectionRequest = caller(),
  host: RepositoryHost = servers.host(),
  waitPolicy: GatePolicy = policy,
  subject: Subject = sampleSubject(),
  limits: Limits = generous,
) {
  const settings = {
    reader: githubChanges(servers.instance),
    policy: waitPolicy,
    subject,
    ...limits,
  };

  return observeChange(host, settings, observation, request);
}

/** Take one step of a stored wait under its own limits. */
function limitedStep(
  servers: ChangeServers,
  observation: unknown,
  changes: Partial<Limits>,
  request: InspectionRequest = caller(),
) {
  const limits = {
    ...generous,
    ...changes,
  };

  return step(servers, observation, request, servers.host(), policy, sampleSubject(), limits);
}

/** Count the requests that both servers received. */
function sentRequests({ api, storage }: ChangeServers) {
  return api.requests().length + storage.requests().length;
}

/** Take one step and advance the clock until it is due. */
const poll = Effect.fn(
  /** Fork the step, so that the clock can move while it sleeps. */
  function* pollWhenDue(
    servers: ChangeServers,
    observation: ChangeObservation,
    waitPolicy: GatePolicy = policy,
    subject: Subject = sampleSubject(),
  ) {
    const now = yield* Clock.currentTimeMillis;

    const fiber = yield* Effect.forkChild(
      step(servers, observation, caller(), servers.host(), waitPolicy, subject),
    );

    yield* TestClock.adjust(Math.max(0, observation.notBefore - now));

    return yield* Fiber.join(fiber);
  },
);

/** Serve the check of the scanner alone beside the statuses. */
function serveScan(servers: ChangeServers, conclusion: string | null) {
  const check = checkBody({
    id: 9001,
    name: "scan",
    app: apps.scanner,
    conclusion,
  });

  /** Return the same check each time. */
  function items() {
    return [check];
  }

  servers.list(changeRoutes.checks(commits.head), {
    items,
    field: "check_runs",
  });
}

/** Serve the only workflow run of the head with the given event. */
function serveRun(servers: ChangeServers, event: string) {
  const run = {
    id: workflow.runId,
    workflow_id: workflow.id,
    path: workflow.path,
    event,
    head_sha: commits.head,
    run_attempt: 2,
    status: "completed",
    conclusion: "success",
    check_suite_id: apps.actions.suiteId,
    created_at: moment(14),
    head_branch: sourceBranch.ref,
    head_repository: {
      id: Number(changeIdentities.forkId),
    },
  };

  /** Return the run for its own commit alone, as the host does. */
  function items({ query }: ServedRequest) {
    return query.head_sha === commits.head ? [run] : [];
  }

  servers.list(changeRoutes.runs, {
    items,
    field: "workflow_runs",
  });
}

/** Make the edit of the workflow file the only change. */
function serveWorkflowEdit(servers: ChangeServers) {
  const file = {
    sha: commits.head,
    filename: workflow.path,
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
  };

  /** Return the same file each time. */
  function items() {
    return [file];
  }

  servers.update({
    changedFiles: 1,
  });

  servers.list(changeRoutes.files, {
    items,
  });
}

/** Detect a request for the changed files, which only an inspection sends. */
function asksFiles({ route }: ServedRequest) {
  return route === changeRoutes.files;
}

/** Count the requests that only an inspection sends. */
function inspections({ api }: ChangeServers) {
  return api.requests().filter(asksFiles).length;
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the given fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Require a refusal that carries nothing of the stored inspection. */
function expectSilentRefusal(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: expected,
  });

  const written = JSON.stringify(observed);

  for (const stored of ["widget count", "sample-reviewer", "##[error]"]) {
    expect(written).not.toContain(stored);
  }
}

/** Require a finished first poll that passed. */
function expectPassed({ state, observation, result }: ObservationStep, at: number) {
  expect([state, result?.status, result?.sha]).toEqual(["settled", "passed", commits.head]);

  expect([observation.polls, observation.notBefore]).toEqual([1, at + 15_000]);

  expect(observation.last?.candidate.head).toBe(commits.head);
}

it.effect.each<[string, object]>([
  [
    "an extra field",
    {
      extra: true,
    },
  ],
  [
    "a negative count",
    {
      polls: -1,
    },
  ],
  [
    "a policy of its own",
    {
      policy,
    },
  ],
])(
  "refuse a record with %s before a request",
  /** The sound record passes afterwards. */
  function refuseRecord([, change]) {
    return onServers(
      Effect.fn(
        /** Count the requests of both refusals. */
        function* decodeFirst(servers) {
          const sound = yield* started(servers);

          const before = servers.api.requests().length;

          const broken = {
            ...sound,
            ...change,
          };

          const observed = yield* Effect.result(step(servers, broken));

          const released = yield* Effect.result(
            releaseObservation(servers.host(), broken, caller()),
          );

          const refused = {
            _tag: "ReferenceRejected",
            reason: "Malformed",
          };

          expectSilentRefusal(observed, refused);

          expectSilentRefusal(released, refused);

          expectEqual(servers.api.requests().length, before);

          expectPassed(yield* poll(servers, sound), 0);
        },
      ),
    )();
  },
);

it.effect(
  "sleep until the poll is due before any request",
  onServers(
    Effect.fn(
      /** The step is due after ten seconds. */
      function* waitForDue(servers) {
        const observation = yield* started(servers, {
          notBefore: 10_000,
        });

        const before = servers.api.requests().length;

        const fiber = yield* Effect.forkChild(step(servers, observation));

        yield* TestClock.adjust(9999);

        expectEqual([fiber.pollUnsafe(), servers.api.requests().length], [undefined, before]);

        yield* TestClock.adjust(1);

        expectPassed(yield* Fiber.join(fiber), 10_000);
      },
    ),
  ),
);

it.effect(
  "double the wait up to five minutes and settle once the checks pass",
  onServers(
    Effect.fn(
      /** The third attempt runs for six polls. */
      function* backOff(servers) {
        servers.update({
          runAttempt: 3,
        });

        let observation = yield* started(servers);

        const states: string[] = [];

        const waits: number[] = [];

        for (let count = 1; count <= 6; count += 1) {
          const polled = yield* poll(servers, observation);

          const now = yield* Clock.currentTimeMillis;

          states.push(polled.state);

          waits.push(polled.observation.notBefore - now);

          observation = polled.observation;
        }

        servers.update({
          runAttempt: 2,
        });

        const last = yield* poll(servers, observation);

        expectEqual(states, Array(6).fill("waiting"));

        expectEqual(waits, [15_000, 30_000, 60_000, 120_000, 240_000, 300_000]);

        expectFields(last, {
          state: "settled",
          observation: {
            polls: 7,
          },
          result: {
            status: "passed",
          },
        });
      },
    ),
  ),
);

it.effect.each<[string, string]>([
  ["failure", "failed"],
  ["cancelled", "inconclusive"],
  ["skipped", "inconclusive"],
])(
  "end the wait without a pass after a %s check",
  /** A final conclusion cannot change. */
  function settleConclusion([conclusion, status]) {
    return onServers(
      Effect.fn(
        /** Keep the run of the sample and end the scan this way. */
        function* endWait(servers) {
          /** Return the successful test and the ended scan. */
          function items() {
            return [
              checkBody({
                id: 8201,
                name: "test",
                app: apps.actions,
                conclusion: "success",
              }),
              checkBody({
                id: 9001,
                name: "scan",
                app: apps.scanner,
                conclusion,
              }),
            ];
          }

          servers.list(changeRoutes.checks(commits.head), {
            items,
            field: "check_runs",
          });

          const polled = yield* poll(servers, yield* started(servers));

          expectFields(polled, {
            state: "settled",
            result: {
              status,
            },
          });
        },
      ),
    )();
  },
);

it.effect(
  "settle as unresolved when the change has another head",
  onServers(
    Effect.fn(
      /** The wait and the rules name the earlier head, and the change has left it. */
      function* otherHead(servers) {
        const observation = yield* started(servers, {
          head: commits.previousHead,
        });

        const polled = yield* poll(servers, observation, policy, {
          ...sampleSubject(),
          head: commits.previousHead,
        });

        expectFields(polled, {
          state: "settled",
          result: {
            status: "inconclusive",
            sha: null,
            reasons: [
              {
                code: "candidateUnresolved",
              },
            ],
          },
        });
      },
    ),
  ),
);

it.effect(
  "settle as unresolved when the change has another target branch",
  onServers(
    Effect.fn(
      /** The other branch has the same tip. The same wait passes before the move. */
      function* otherTarget(servers) {
        const observation = yield* started(servers);

        const sound = yield* poll(servers, observation);

        servers.update({
          targetBranch: otherBranch,
        });

        const moved = yield* poll(servers, observation);

        expectPassed(sound, 0);

        expectFields(moved, {
          state: "settled",
          result: {
            status: "inconclusive",
            sha: null,
            reasons: [
              {
                code: "candidateUnresolved",
              },
            ],
          },
        });
      },
    ),
  ),
);

/** Require the commit status of the preview alone. */
const statusPolicy: GatePolicy = {
  candidate: {
    kind: "head",
  },
  checks: [
    {
      kind: "status",
      context: "deploy/preview",
      creatorId: String(accounts.automation.id),
    },
  ],
};

it.effect(
  "settle without a commit when the target branch changes during a poll",
  onServers(
    Effect.fn(
      /** The same wait passes once the branch is back and stays. */
      function* retargetDuringPoll(servers) {
        const observation = yield* started(servers);

        /** Move the change to the other branch. */
        function move() {
          servers.update({
            targetBranch: otherBranch,
          });
        }

        servers.api.runStepAt(changeRoutes.reviews, 1, move);

        const moved = yield* poll(servers, observation, statusPolicy);

        servers.update({
          targetBranch,
        });

        const sound = yield* poll(servers, observation, statusPolicy);

        expectFields(sound, {
          state: "settled",
          result: {
            status: "passed",
            sha: commits.head,
          },
        });

        expectFields(moved, {
          state: "settled",
          result: {
            status: "inconclusive",
            sha: null,
            reasons: [
              {
                code: "candidateUnresolved",
              },
            ],
          },
        });
      },
    ),
  ),
);

it.effect(
  "keep the wait open for a check of another event",
  onServers(
    Effect.fn(
      /** The run of the required event is listed at the second poll. */
      function* awaitEvent(servers) {
        serveRun(servers, "push");

        const first = yield* poll(servers, yield* started(servers));

        serveRun(servers, workflow.event);

        const second = yield* poll(servers, first.observation);

        expectFields(first, {
          state: "waiting",
          result: {
            status: "inconclusive",
            reasons: [
              {
                code: "wrongWorkflow",
              },
            ],
          },
        });

        expectFields(second, {
          state: "settled",
          result: {
            status: "passed",
          },
        });
      },
    ),
  ),
);

it.effect(
  "settle at once after an edit of the workflow file",
  onServers(
    Effect.fn(
      /** The same wait passes without the edit. */
      function* editWorkflow(servers) {
        const observation = yield* started(servers);

        const sound = yield* poll(servers, observation);

        serveWorkflowEdit(servers);

        const edited = yield* poll(servers, observation);

        expectPassed(sound, 0);

        expectFields(edited, {
          state: "settled",
          result: {
            status: "inconclusive",
            reasons: [
              {
                code: "workflowChanged",
              },
            ],
          },
        });
      },
    ),
  ),
);

it.effect(
  "expire at the deadline and judge nothing",
  onServers(
    Effect.fn(
      /** The second step starts at the deadline and inspects nothing. */
      function* expire(servers) {
        serveScan(servers, null);

        const first = yield* poll(
          servers,
          yield* started(servers, {
            deadline: 10_000,
          }),
        );

        const before = inspections(servers);

        const second = yield* poll(servers, first.observation);

        expectEqual([first.state, first.observation.notBefore], ["waiting", 10_000]);

        expectFields(second, {
          state: "expired",
          result: null,
        });

        expectEqual(second.observation.last, first.observation.last);

        expectEqual([inspections(servers), second.observation.polls], [before, 1]);
      },
    ),
  ),
);

it.effect.each<[string, Partial<ChangeObservation>]>([
  [
    "a passed deadline",
    {
      deadline: 10_000,
    },
  ],
  [
    "60 finished polls",
    {
      polls: 60,
    },
  ],
])(
  "judge no green stored inspection after %s",
  /** The same record in time is inspected again and passes. */
  function expireGreen([, change]) {
    return onServers(
      Effect.fn(
        /** Every check of the stored inspection succeeded. */
        function* judgeNothing(servers) {
          const observation = yield* inspectedWait(servers);

          const initial = inspections(servers);

          const sound = yield* step(servers, observation);

          yield* TestClock.adjust(10_001);

          const before = inspections(servers);

          const ended = yield* step(servers, {
            ...observation,
            ...change,
          });

          expectFields(sound, {
            state: "settled",
            result: {
              status: "passed",
              sha: commits.head,
            },
          });

          expectFields(ended, {
            state: "expired",
            result: null,
          });

          expectEqual(ended.observation.last, observation.last);

          expectEqual([before > initial, inspections(servers)], [true, before]);
        },
      ),
    )();
  },
);

it.effect(
  "sleep no longer than the deadline for a later poll",
  onServers(
    Effect.fn(
      /** A poll that is due before the deadline runs first. */
      function* capSleep(servers) {
        const early = yield* started(servers, {
          deadline: 10_000,
          notBefore: 5000,
        });

        const late = yield* started(servers, {
          deadline: 20_000,
          notBefore: 60_000,
        });

        const earlyFiber = yield* Effect.forkChild(step(servers, early));

        yield* TestClock.adjust(5000);

        const polled = yield* Fiber.join(earlyFiber);

        const before = inspections(servers);

        const lateFiber = yield* Effect.forkChild(step(servers, late));

        yield* TestClock.adjust(14_999);

        expectEqual(lateFiber.pollUnsafe(), undefined);

        yield* TestClock.adjust(1);

        const expired = yield* Fiber.join(lateFiber);

        expectFields(polled, {
          state: "settled",
          observation: {
            polls: 1,
          },
        });

        expectFields(expired, {
          state: "expired",
          result: null,
          observation: {
            polls: 0,
          },
        });

        expectEqual(inspections(servers), before);
      },
    ),
  ),
);

it.effect(
  "keep the stored inspection when the verification gets no answer",
  onServers(
    Effect.fn(
      /** The same wait passes before the outage. */
      function* keepLast(servers) {
        const observation = yield* inspectedWait(servers);

        const sound = yield* poll(servers, observation);

        servers.api.answer(changeRoutes.principal, refusal(500));

        const before = inspections(servers);

        const failed = yield* poll(servers, observation);

        expectFields(sound, {
          result: {
            status: "passed",
          },
        });

        expectFields(failed, {
          state: "waiting",
          result: null,
          observation: {
            polls: 2,
          },
        });

        expectEqual(failed.observation.last, observation.last);

        expectEqual(inspections(servers), before);
      },
    ),
  ),
);

it.effect.each<[number, string, number]>([
  [58, "waiting", 1],
  [59, "expired", 1],
  [60, "expired", 0],
])(
  "allow 60 polls, starting with %i finished ones",
  /** Without a stored inspection the expired result is null. */
  function limitPolls([polls, state, inspected]) {
    return onServers(
      Effect.fn(
        /** A pending check keeps the result open. */
        function* countPolls(servers) {
          serveScan(servers, null);

          const observation = yield* started(servers, {
            polls,
          });

          const polled = yield* poll(servers, observation);

          expectEqual([polled.state, inspections(servers) > 0], [state, inspected === 1]);

          expectEqual(polled.result === null, inspected === 0);
        },
      ),
    )();
  },
);

it.effect.each<[string, string, number, Record<string, string>, number]>([
  [
    "the verification is rate limited",
    changeRoutes.principal,
    429,
    {
      "retry-after": "600",
    },
    600_000,
  ],
  ["the host is unavailable", changeRoutes.principal, 500, {}, 15_000],
])(
  "keep the wait open when %s",
  /** The poll counts without a result. */
  function keepOpen([, route, status, headers, notBefore]) {
    return onServers(
      Effect.fn(
        /** Fail after the target was saved. */
        function* failHost(servers) {
          const observation = yield* started(servers);

          servers.api.answer(route, refusal(status, headers));

          const polled = yield* poll(servers, observation);

          expectFields(polled, {
            state: "waiting",
            result: null,
            observation: {
              polls: 1,
              last: null,
              notBefore,
            },
          });
        },
      ),
    )();
  },
);

/** Require a finished poll that waits as long as the host asks. */
function expectDelayed({ observation }: ObservationStep) {
  expect([observation.polls, observation.notBefore]).toEqual([1, 600_000]);

  expect(observation.last).not.toBeNull();
}

it.effect(
  "respect a rate limit of one part",
  onServers(
    Effect.fn(
      /** Only the files are limited. */
      function* limitPart(servers) {
        const observation = yield* started(servers);

        servers.api.answer(
          changeRoutes.files,
          refusal(429, {
            "retry-after": "600",
          }),
        );

        expectDelayed(yield* poll(servers, observation));
      },
    ),
  ),
);

/** Keep the host as it is. */
function unchanged(host: RepositoryHost) {
  return host;
}

/** Give the entry of one alias another repository. */
function remapEntry([alias, mapping]: [string, RepositoryMapping]): [string, RepositoryMapping] {
  return [
    alias,
    {
      ...mapping,
      repositoryId: "999",
    },
  ];
}

/** Point the alias of the sample at another repository. */
function remapped(host: RepositoryHost): RepositoryHost {
  return {
    ...host,
    directory: {
      ...host.directory,
      mappings: new Map(Array.from(host.directory.mappings, remapEntry)),
    },
  };
}

it.effect(
  "release a stored wait unchanged and inspect nothing",
  onServers(
    Effect.fn(
      /** The target is verified, and no list is read. */
      function* release(servers) {
        const observation = yield* inspectedWait(servers);

        const before = inspections(servers);

        const released = yield* releaseObservation(servers.host(), observation, caller());

        expectEqual(released, observation);

        expectEqual(inspections(servers), before);
      },
    ),
  ),
);

it.effect.each<[string, InspectionRequest, (host: RepositoryHost) => RepositoryHost, object]>([
  [
    "a withdrawn grant",
    withdrawn(),
    unchanged,
    {
      _tag: "AccessDenied",
    },
  ],
  [
    "another project",
    {
      ...caller(),
      projectId: "PROJECT-b",
    },
    unchanged,
    {
      _tag: "AccessDenied",
    },
  ],
  [
    "a changed target",
    caller(),
    remapped,
    {
      reason: "Changed",
    },
  ],
])(
  "refuse %s without the stored evidence",
  /** The owner receives the same record first. */
  function refuseCaller([, request, change, expected]) {
    return onServers(
      Effect.fn(
        /** Both functions refuse alike. */
        function* refuseBoth(servers) {
          const observation = yield* inspectedWait(servers);

          yield* releaseObservation(servers.host(), observation, caller());

          const released = yield* Effect.result(
            releaseObservation(change(servers.host()), observation, request),
          );

          const observed = yield* Effect.result(
            step(servers, observation, request, change(servers.host())),
          );

          expectSilentRefusal(released, expected);

          expectSilentRefusal(observed, expected);
        },
      ),
    )();
  },
);

/** Keep the stored wait as it is. */
function sameWait(wait: ChangeObservation) {
  return wait;
}

/** Remove the change from the saved target of a stored wait and keep every other field. */
function withoutChange(wait: ChangeObservation): ChangeObservation {
  const { object: _object, ...saved } = wait.saved;

  return {
    ...wait,
    saved,
  };
}

/** Require a step that has ended although the clock stood still. */
function expectEnded(fiber: Fiber.Fiber<unknown, unknown>) {
  expect(fiber.pollUnsafe()).toBeDefined();
}

it.effect.each<[string, Partial<Subject>, (wait: ChangeObservation) => ChangeObservation]>([
  [
    "another configured repository",
    {
      alias: "another-repository",
    },
    sameWait,
  ],
  [
    "another change number",
    {
      change: sampleNumber + 1,
    },
    sameWait,
  ],
  ["no change at all", {}, withoutChange],
  [
    "another head",
    {
      head: commits.previousHead,
    },
    sameWait,
  ],
  [
    "another target branch",
    {
      targetBranch: otherBranch,
    },
    sameWait,
  ],
])(
  "refuse a wait about %s without a request",
  /** The unchanged wait passes afterwards under the rules of the sample. */
  function refuseSubject([, difference, alter]) {
    return onServers(
      Effect.fn(
        /** The refused step is not due yet, so it must end before it would sleep. */
        function* refuseOtherSubject(servers) {
          const observation = yield* inspectedWait(servers);

          const stored = {
            ...alter(observation),
            notBefore: 10_000,
          };

          const subject = {
            ...sampleSubject(),
            ...difference,
          };

          const before = servers.api.requests().length;

          const fiber = yield* Effect.forkChild(
            step(servers, stored, caller(), servers.host(), policy, subject),
          );

          yield* TestClock.adjust(0);

          expectEnded(fiber);

          const observed = yield* Effect.result(Fiber.join(fiber));

          expectSilentRefusal(observed, {
            _tag: "ReferenceRejected",
            reason: "Conflict",
          });

          expectEqual(servers.api.requests().length, before);

          const sound = yield* step(servers, observation);

          expectFields(sound, {
            state: "settled",
            result: {
              status: "passed",
              sha: commits.head,
            },
          });
        },
      ),
    )();
  },
);

it.effect(
  "continue a stored wait in a new process with GET requests only",
  onServers(
    Effect.fn(
      /** The record passes through JSON between two polls, then it is released. */
      function* restart(servers) {
        serveScan(servers, null);

        const first = yield* poll(servers, yield* started(servers));

        const stored: unknown = JSON.parse(JSON.stringify(first.observation));

        const decoded = Result.getOrThrow(decodeChangeObservation(stored));

        const second = yield* poll(servers, decoded);

        yield* releaseObservation(servers.host(), second.observation, caller());

        expectEqual(
          [second.observation.polls, second.observation.deadline, second.state],
          [2, hour, "waiting"],
        );

        expectEqual([servers.api.mutations(), servers.storage.mutations()], [0, 0]);
      },
    ),
  ),
);

/** Require a stored inspection whose serialized record holds no marker of a credential. */
function expectStoredWithout(observation: ChangeObservation, marker: string) {
  expect(observation.last).not.toBeNull();

  expect(JSON.stringify(observation)).not.toContain(marker);
}

it.effect(
  "store no credential of a comment in the wait",
  onServers(
    Effect.fn(
      /** One poll stores the comments of the change. */
      function* storeRedactedComment(servers) {
        const comment = {
          id: 6301,
          user: accounts.author,
          body: `Set API_TOKEN=${logSecretMarker} first`,
          created_at: moment(23),
          updated_at: moment(23),
        };

        /** Return the same comment each time. */
        function items() {
          return [comment];
        }

        servers.list(changeRoutes.comments, {
          items,
        });

        const polled = yield* poll(servers, yield* started(servers));

        expectStoredWithout(polled.observation, logSecretMarker);
      },
    ),
  ),
);

/** Lie far beyond every wait limit of a case. */
const farTime = 10_000 * hour;

it.effect(
  "limit a stored deadline from the time of each step",
  onServers(
    Effect.fn(
      /** The second step has a shorter limit and starts later, so its own time counts. */
      function* limitDeadline(servers) {
        serveScan(servers, null);

        const stored = yield* started(servers, {
          deadline: farTime,
        });

        const first = yield* limitedStep(servers, stored, {
          waitLimit: 30_000,
        });

        yield* TestClock.adjust(20_000);

        const second = yield* limitedStep(servers, first.observation, {
          waitLimit: 5000,
        });

        expectFields(first, {
          state: "waiting",
          observation: {
            deadline: 30_000,
            notBefore: 15_000,
          },
        });

        expectFields(second, {
          state: "waiting",
          observation: {
            deadline: 25_000,
            polls: 2,
          },
        });
      },
    ),
  ),
);

it.effect(
  "end the sleep for a far poll time at the wait limit",
  onServers(
    Effect.fn(
      /** The wait expires once the clock reaches the limit, not the stored time. */
      function* limitSleep(servers) {
        const stored = yield* started(servers, {
          notBefore: farTime,
        });

        const fiber = yield* Effect.forkChild(
          limitedStep(servers, stored, {
            waitLimit: 10_000,
          }),
        );

        yield* TestClock.adjust(9999);

        expectEqual(fiber.pollUnsafe(), undefined);

        yield* TestClock.adjust(1);

        const ended = yield* Fiber.join(fiber);

        expectFields(ended, {
          state: "expired",
          result: null,
          observation: {
            deadline: 10_000,
            notBefore: 10_000,
          },
        });
      },
    ),
  ),
);

it.effect(
  "keep stored times below the wait limit as they are",
  onServers(
    Effect.fn(
      /** The step is due at its stored time, and the deadline stays. */
      function* keepTimes(servers) {
        const stored = yield* started(servers, {
          deadline: 40_000,
          notBefore: 10_000,
        });

        const fiber = yield* Effect.forkChild(
          limitedStep(servers, stored, {
            waitLimit: 50_000,
          }),
        );

        yield* TestClock.adjust(10_000);

        const polled = yield* Fiber.join(fiber);

        expectFields(polled, {
          state: "settled",
          observation: {
            deadline: 40_000,
            notBefore: 25_000,
          },
        });
      },
    ),
  ),
);

it.effect.each<[string, InspectionRequest, (host: RepositoryHost) => RepositoryHost, object]>([
  [
    "a withdrawn grant",
    withdrawn(),
    unchanged,
    {
      _tag: "AccessDenied",
    },
  ],
  [
    "another project",
    {
      ...caller(),
      projectId: "PROJECT-b",
    },
    unchanged,
    {
      _tag: "AccessDenied",
    },
  ],
  [
    "a changed target",
    caller(),
    remapped,
    {
      reason: "Changed",
    },
  ],
])(
  "refuse %s before the sleep and without a request",
  /** The owner completes the same wait afterwards. */
  function refuseBeforeSleep([, request, change, expected]) {
    return onServers(
      Effect.fn(
        /** The clock stands still until the step has ended. */
        function* refuseAtOnce(servers) {
          const observation = yield* inspectedWait(servers);

          const stored = {
            ...observation,
            notBefore: 10_000,
          };

          const before = sentRequests(servers);

          const fiber = yield* Effect.forkChild(
            step(servers, stored, request, change(servers.host())),
          );

          yield* TestClock.adjust(0);

          expectEnded(fiber);

          const observed = yield* Effect.result(Fiber.join(fiber));

          expectSilentRefusal(observed, expected);

          expectEqual(sentRequests(servers), before);

          const sound = yield* poll(servers, stored);

          expectFields(sound, {
            state: "settled",
            result: {
              status: "passed",
            },
          });
        },
      ),
    )();
  },
);

/** Hold a grant that a test can withdraw, and count how often it is read. */
function countedGrant() {
  let granted = true;

  let reads = 0;

  /** Read the present grant. */
  function currentFacts() {
    reads += 1;

    return granted
      ? Effect.succeed(grantedFacts())
      : Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );
  }

  /** Withdraw the grant for every later read. */
  function revoke() {
    granted = false;
  }

  /** Count the reads so far. */
  function timesRead() {
    return reads;
  }

  const request: InspectionRequest = {
    ...caller(),
    facts: Effect.suspend(currentFacts),
  };

  return {
    request,
    revoke,
    timesRead,
  };
}

it.effect.each<[string, boolean]>([
  ["refuse a grant that ends during the sleep and send nothing", true],
  ["complete the poll of a grant that lasts through the sleep", false],
])(
  "%s",
  /** A grant that lasts completes the poll. */
  function checkAroundSleep([, isWithdrawn]) {
    return onServers(
      Effect.fn(
        /** Change the grant while the step sleeps. */
        function* sleepWithGrant(servers) {
          const observation = yield* inspectedWait(servers);

          const stored = {
            ...observation,
            notBefore: 10_000,
          };

          const grant = countedGrant();

          const before = sentRequests(servers);

          const fiber = yield* Effect.forkChild(step(servers, stored, grant.request));

          yield* TestClock.adjust(0);

          const readBeforeSleep = grant.timesRead() > 0;

          if (isWithdrawn) {
            grant.revoke();
          }

          yield* TestClock.adjust(10_000);

          const observed = yield* Effect.result(Fiber.join(fiber));

          expectEqual(readBeforeSleep, true);

          if (isWithdrawn) {
            expectSilentRefusal(observed, {
              _tag: "AccessDenied",
            });

            expectEqual(sentRequests(servers), before);

            return;
          }

          expectFields(observed, {
            _tag: "Success",
            success: {
              state: "settled",
            },
          });
        },
      ),
    )();
  },
);

it.effect(
  "count every request of each poll in the stored wait",
  onServers(
    Effect.fn(
      /** The first record has no count, which stands for none. */
      function* countCalls(servers) {
        serveScan(servers, null);

        const stored = yield* started(servers);

        const before = sentRequests(servers);

        const first = yield* poll(servers, stored);

        const firstCalls = sentRequests(servers) - before;

        const second = yield* poll(servers, first.observation);

        const allCalls = sentRequests(servers) - before;

        expect(firstCalls).toBeGreaterThan(0);

        expect(allCalls).toBeGreaterThan(firstCalls);

        expectFields(first.observation, {
          calls: firstCalls,
        });

        expectFields(second.observation, {
          calls: allCalls,
        });
      },
    ),
  ),
);

it.effect.each<[string, string, number]>([
  ["an outage of the verification", changeRoutes.principal, 500],
  ["a rate limit of the verification", changeRoutes.principal, 429],
  ["a rate limit of the files", changeRoutes.files, 429],
])(
  "count the requests of a poll with %s",
  /** The count adds to the one of the record. */
  function countFailedPoll([, route, status]) {
    return onServers(
      Effect.fn(
        /** The record already holds five requests. */
        function* countFailure(servers) {
          const observation = yield* started(servers);

          const stored = {
            ...observation,
            calls: 5,
          };

          servers.api.answer(route, refusal(status));

          const before = sentRequests(servers);

          const polled = yield* poll(servers, stored);

          const sent = sentRequests(servers) - before;

          expect(sent).toBeGreaterThan(0);

          expectFields(polled, {
            state: "waiting",
            observation: {
              calls: 5 + sent,
            },
          });
        },
      ),
    )();
  },
);

/** Poll a stored wait once under a limit of requests and count what was sent. */
const pollWithin = Effect.fn(
  /** A step that is due at once needs no clock change. */
  function* sendWithin(servers: ChangeServers, stored: unknown, callLimit: number) {
    const before = sentRequests(servers);

    const polled = yield* limitedStep(servers, stored, {
      callLimit,
    });

    return {
      polled,
      sent: sentRequests(servers) - before,
    };
  },
);

it.effect.each<[string, number]>([
  ["inside the verification", 2],
  ["inside the inspection", 6],
])(
  "expire without a pass at a call limit %s",
  /** The limit that equals the need of one poll passes. */
  function stopAtCallLimit([, callLimit]) {
    return onServers(
      Effect.fn(
        /** Measure the need of one poll first. */
        function* limitCalls(servers) {
          const stored = yield* started(servers);

          const sound = yield* pollWithin(servers, stored, generous.callLimit);

          const enough = yield* pollWithin(servers, stored, sound.sent);

          const short = yield* pollWithin(servers, stored, callLimit);

          expectFields(enough.polled, {
            state: "settled",
            result: {
              status: "passed",
            },
            observation: {
              calls: sound.sent,
            },
          });

          expectEqual(short.sent, callLimit);

          expectFields(short.polled, {
            state: "expired",
            observation: {
              calls: callLimit,
            },
          });

          expect(short.polled.result?.status).not.toBe("passed");
        },
      ),
    )();
  },
);

it.effect.each<[string, number]>([
  ["at the limit", 500],
  ["far above the limit", 1_000_000],
])(
  "expire a wait with its calls %s without a request",
  /** One call below the limit the step still sends a request, and a stranger is refused. */
  function expireSpent([, calls]) {
    return onServers(
      Effect.fn(
        /** The stored inspection is green. */
        function* expireWithoutRequest(servers) {
          const observation = yield* inspectedWait(servers);

          const spent = {
            ...observation,
            calls,
          };

          const almostSpent = {
            ...observation,
            calls: 499,
          };

          const ended = yield* pollWithin(servers, spent, 500);

          const refused = yield* Effect.result(
            limitedStep(
              servers,
              spent,
              {
                callLimit: 500,
              },
              withdrawn(),
            ),
          );

          const open = yield* pollWithin(servers, almostSpent, 500);

          expectEqual(ended.sent, 0);

          expectFields(ended.polled, {
            state: "expired",
            result: null,
            observation: {
              calls,
              polls: 1,
            },
          });

          expectSilentRefusal(refused, {
            _tag: "AccessDenied",
          });

          expectEqual(open.sent, 1);
        },
      ),
    )();
  },
);

/** Ask with a budget of requests that the caller sets for itself. */
function budgetedCaller(calls: number): InspectionRequest {
  const limits = {
    calls,
  };

  return {
    ...caller(),
    budget: {
      limits,
      problem: inspectHostBudget(limits, stage, repositoryMeasures),
    },
  };
}

it.effect(
  "stop at a smaller budget of the caller and fail the step",
  onServers(
    Effect.fn(
      /** A budget that covers the poll passes under the same call limit. */
      function* keepBudget(servers) {
        const stored = yield* started(servers);

        const before = sentRequests(servers);

        const failed = yield* Effect.result(
          limitedStep(
            servers,
            stored,
            {
              callLimit: 1000,
            },
            budgetedCaller(2),
          ),
        );

        const sent = sentRequests(servers) - before;

        const sound = yield* limitedStep(
          servers,
          stored,
          {
            callLimit: 1000,
          },
          budgetedCaller(1000),
        );

        expectEqual(sent, 2);

        expectSilentRefusal(failed, {
          _tag: "RepositoryFailure",
          reason: "Exhausted",
        });

        expectFields(sound, {
          state: "settled",
          result: {
            status: "passed",
          },
        });
      },
    ),
  ),
);

/** Give the workflow file another content at the tip of the target branch. */
function serveOtherWorkflowAtTip(servers: ChangeServers) {
  servers.update({
    workflowBlobs: {
      [commits.head]: workflowBlobs.present,
      [commits.targetTip]: workflowBlobs.earlier,
      [commits.merge]: workflowBlobs.present,
    },
  });
}

it.effect(
  "settle at once on another workflow file at the target tip",
  onServers(
    Effect.fn(
      /** The same wait passes while both files are equal. */
      function* differAtTip(servers) {
        const observation = yield* started(servers);

        const sound = yield* poll(servers, observation);

        serveOtherWorkflowAtTip(servers);

        const differing = yield* poll(servers, observation);

        expectPassed(sound, 0);

        expectFields(differing, {
          state: "settled",
          result: {
            status: "inconclusive",
            reasons: [
              {
                code: "workflowDiffers",
              },
            ],
          },
        });
      },
    ),
  ),
);

it.effect(
  "keep the wait open while the origin of a run is unknown",
  onServers(
    Effect.fn(
      /** The events of the change cannot be read, then they can. */
      function* awaitOrigin(servers) {
        const observation = yield* started(servers);

        const sound = yield* poll(servers, observation);

        servers.api.answer(changeRoutes.events, refusal(404));

        const unknown = yield* poll(servers, observation);

        expectPassed(sound, 0);

        expectFields(unknown, {
          state: "waiting",
          result: {
            status: "inconclusive",
            reasons: [
              {
                code: "runOriginUnknown",
              },
            ],
          },
        });
      },
    ),
  ),
);

/** Leave every request for the discussions pending and report each one. */
function silentDiscussions(host: RepositoryHost, calls: Queue.Queue<string>): RepositoryHost {
  const routes = [changeRoutes.reviews, changeRoutes.threadComments, changeRoutes.comments];

  const fetch = new Proxy(host.fetch, {
    /** Answer everything except the three lists. */
    apply(target, self, parameters: Parameters<typeof globalThis.fetch>) {
      const { pathname } = new URL(String(parameters[0]));

      /** Detect the list that the request asks for. */
      function asks(route: string) {
        return pathname.endsWith(route);
      }

      const isDiscussion = routes.some(asks);

      if (!isDiscussion) {
        return Reflect.apply(target, self, parameters);
      }

      Effect.runSync(Queue.offer(calls, pathname));

      return new Promise<Response>(
        /** Neither resolve nor reject. */
        function keepPending() {},
      );
    },
  });

  return {
    ...host,
    fetch,
  };
}

/** Wait for the next silent request, or fail when the step ends before it. */
function nextSilent<A, E>(calls: Queue.Queue<string>, fiber: Fiber.Fiber<A, E>) {
  const endedEarly = Effect.andThen(
    Fiber.join(fiber),
    Effect.die(Error("The step ended without the expected request")),
  );

  return Effect.raceFirst(Queue.take(calls), endedEarly);
}

it.effect(
  "end silent discussion lists 40 seconds after the start",
  onServers(
    Effect.fn(
      /** The same wait reads the reviews while the host answers. */
      function* limitDiscussions(servers) {
        const observation = yield* started(servers);

        const sound = yield* poll(servers, observation);

        const calls = yield* Queue.unbounded<string>();

        const host = silentDiscussions(servers.host(), calls);

        const fiber = yield* Effect.forkChild(step(servers, observation, caller(), host));

        yield* nextSilent(calls, fiber);

        // The first list ends with the deadline of its request.
        yield* TestClock.adjust(30_000);

        yield* nextSilent(calls, fiber);

        // The second list ends at the common limit, and the third gets no time.
        yield* TestClock.adjust(10_000);

        const polled = yield* Fiber.join(fiber);

        expectFields(sound.observation.last, {
          reviews: {
            coverage: "complete",
          },
        });

        expectFields(polled.observation.last, {
          checks: {
            coverage: "complete",
          },
          reviews: {
            coverage: "unavailable",
          },
          threads: {
            coverage: "unavailable",
          },
          comments: {
            coverage: "unavailable",
          },
        });
      },
    ),
  ),
);

it.effect(
  "inspect a saved target without a change by its head",
  onServers(
    Effect.fn(
      /** A revision has no files. */
      function* observeRevision(servers) {
        const request = {
          ...caller(),
          reference: revisionReference,
        };

        const observation = yield* started(servers, {}, request);

        const polled = yield* poll(servers, observation, policy, revisionSubject());

        expectFields(polled, {
          state: "settled",
          result: {
            status: "passed",
            sha: commits.head,
            caveats: ["testedCommitUnknown", "workflowUnverified", "producerUnproven"],
          },
        });

        expectEqual(inspections(servers), 0);
      },
    ),
  ),
);
