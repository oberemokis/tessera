import { expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import type { RepositoryMapping } from "../core/repository.ts";
import type { GatePolicy } from "../evaluation/change-gate.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  accounts,
  apps,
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
  targetBranch,
  workflow,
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
import { lookupRepository, type RepositoryHost } from "./repository-host.ts";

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

/** Take one step of a stored wait. */
function step(
  servers: ChangeServers,
  observation: unknown,
  request: InspectionRequest = caller(),
  host: RepositoryHost = servers.host(),
  waitPolicy: GatePolicy = policy,
  subject: Subject = sampleSubject(),
) {
  const settings = {
    reader: githubChanges(servers.instance),
    policy: waitPolicy,
    subject,
  };

  return observeChange(host, settings, observation, request);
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
            caveats: ["testedCommitUnknown", "workflowUnverified"],
          },
        });

        expectEqual(inspections(servers), 0);
      },
    ),
  ),
);
