import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import type { HostDenied } from "./core/host-operation.ts";
import { RepositoryBinding } from "./core/repository.ts";
import { sha256 } from "./digest.ts";
import { expectUnsentRefusal } from "./host-outcome-fixture.ts";
import {
  checkThenChange,
  countingStore,
  expectCheckedLast,
  storeAfterMark,
  watchLastCheck,
} from "./last-check-fixture.ts";
import { callerSteppingBeforeFacts, replaceDecisions } from "./owner-fixture.ts";
import { decodeApproval } from "./policies/approval.ts";
import { accounts, checkBody, moment, refusal } from "./runtime/change-inspection-fixture.ts";
import {
  mergeBranches,
  mergeChange as changeNumber,
  mergeCheck,
  mergeHost,
  mergeRevisions,
  mergeSite,
  type MergeHost,
} from "./runtime/change-merge-fixture.ts";
import type { MergeCommit } from "./runtime/change-merge.ts";
import { githubChanges } from "./runtime/github-changes.ts";
import {
  firstSite,
  repositoryServers,
  routes,
  sampleNumber,
  success,
  type Answer,
  type LoopbackServer,
} from "./runtime/repository-host-fixture.ts";
import { lookupRepository } from "./runtime/repository-host.ts";
import { decideApproval } from "./state/postgres-approvals.ts";
import { hostOperationStore } from "./state/postgres-host-operations.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { mergeChange, previewMerge, type MergeServices } from "./orchestration/change-merge.ts";

/** Receive the loopback servers of one test. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

/** Receive a request for a preview. */
type PreviewRequest = Parameters<typeof previewMerge>[0];

/** Receive a request for a merge, which names the approved candidate. */
type Request = Parameters<typeof mergeChange>[0];

/** Receive the user's reference to a repository or a change. */
type Reference = Parameters<typeof lookupRepository>[1]["reference"];

/** Receive the terms and the grant of a consumed approval. */
type Authority = Parameters<typeof mergeChange>[1];

/** Hold one served review. */
type ServedReview = {
  /** Identify the review. */
  readonly id: number;

  /** Name the reviewer. */
  readonly user: (typeof accounts)["reviewer"];

  /** State the decision in GitHub's spelling. */
  readonly state: string;

  /** Supply the reviewed commit. */
  readonly commit_id: string;

  /** Supply the time of submission. */
  readonly submitted_at: string;

  /** Supply the text. */
  readonly body: string;
};

/** Hold what one test can change about the host and the current authority. */
type World = {
  /** Control the host. */
  readonly merge: MergeHost;

  /** Serve further routes. */
  readonly server: LoopbackServer;

  /** List the reviews that the inspection reads. */
  reviews: ServedReview[];

  /** Name the role of the actor at this time. */
  role: "implementer" | "reviewer";

  /** Hold the terms that the current facts must match. */
  scope: Authority["scope"] | null;
};

/** Receive the recorded decisions of one merge. */
type Decisions = ReturnType<World["merge"]["adoption"]>[];

/** Change the decisions in the list that a running call reads. */
type DecisionChange = (decisions: Decisions, world: World) => void;

const actorId = "ACTOR-owner";

const projectId = "PROJECT-a";

const stageId = "STAGE-publish";

const repository = routes.github.repository(mergeSite.path);

const firstPage = "per_page=100&page=1";

/** Name a second check, which the application of the first one reports too. */
const auditCheck = {
  name: "audit",
  producerId: mergeCheck.producerId,
};

/** Require the check of the world and the second one. */
const auditedChecks = {
  candidate: {
    kind: "head",
  },
  checks: [
    {
      kind: "check",
      appId: mergeCheck.producerId,
      name: mergeCheck.name,
    },
    {
      kind: "check",
      appId: auditCheck.producerId,
      name: auditCheck.name,
    },
  ],
} satisfies Decisions[number]["checks"];

/** Add the fields that an inspection reads to the change that the host shows. */
function withInspectedChange(servers: Servers): Servers {
  const server = servers.first;

  const changeRoute = routes.github.change(mergeSite.path, sampleNumber);

  /** Register a reply and complete the one of the change. */
  function answerWith(route: string, reply: () => Answer) {
    /** Add the missing fields to the body. */
    function completed(): Answer {
      const answer = reply();

      return {
        ...answer,
        body: {
          ...Object(answer.body),
          created_at: moment(10),
          updated_at: moment(40),
          changed_files: 1,
          review_comments: 0,
        },
      };
    }

    server.answerWith(route, route === changeRoute ? completed : reply);
  }

  return {
    ...servers,
    first: {
      ...server,
      answerWith,
    },
  };
}

/** Describe one review of the present head or of another commit. */
function reviewBy(
  id: number,
  user: ServedReview["user"],
  state: string,
  commit: string,
): ServedReview {
  return {
    id,
    user,
    state,
    commit_id: commit,
    submitted_at: moment(id - 5090),
    body: "",
  };
}

/** Serve one list in its first page. */
function serveList(server: LoopbackServer, route: string, items: () => unknown) {
  /** Read the list when the request arrives. */
  function reply() {
    return success(items());
  }

  server.answerWith(`${repository}/${route}?${firstPage}`, reply);
}

/** Name the route that lists the check runs of one head. */
function checkRunsRoute(head: string) {
  return `${repository}/commits/${head}/check-runs?${firstPage}&filter=all`;
}

/** Show one finished run of each named check of a head. */
function shownCheckRuns(
  head: string,
  conclusion: "success" | "failure",
  names: readonly string[] = [mergeCheck.name],
) {
  /** Show one run, whose ID follows its place in the list. */
  function shownRun(name: string, index: number) {
    return checkBody({
      id: 9001 + index,
      name,
      app: {
        id: Number(mergeCheck.producerId),
        slug: "scanner",
        suiteId: 77,
      },
      conclusion,
      sha: head,
    });
  }

  return success({
    total_count: names.length,
    check_runs: names.map(shownRun),
  });
}

/** Serve the checks, statuses, runs and comparison of one head. */
function serveHead(
  { server }: World,
  head: string,
  conclusion: "success" | "failure",
  names?: readonly string[],
) {
  server.answer(checkRunsRoute(head), shownCheckRuns(head, conclusion, names));

  server.answer(`${repository}/commits/${head}/statuses?${firstPage}`, success([]));

  server.answer(
    `${repository}/actions/runs?${firstPage}&head_sha=${head}`,
    success({
      total_count: 0,
      workflow_runs: [],
    }),
  );

  server.answer(
    `${repository}/compare/${mergeRevisions.target}...${head}?per_page=1&page=2`,
    success({
      merge_base_commit: {
        sha: mergeRevisions.target,
      },
    }),
  );
}

/** Build a host with one change that is ready and every list that its inspection reads. */
function openWorld(servers: Servers): World {
  const merge = mergeHost(withInspectedChange(servers), "github");

  const world: World = {
    merge,
    server: servers.first,
    reviews: [reviewBy(5101, accounts.reviewer, "APPROVED", mergeRevisions.head)],
    role: "implementer",
    scope: null,
  };

  /** Read the tip of the target as the host holds it now. */
  function branch() {
    return success({
      name: mergeBranches.target,
      commit: {
        sha: merge.forge.tip(mergeBranches.target),
      },
    });
  }

  /** List the present reviews. */
  function reviews() {
    return world.reviews;
  }

  /** List one changed file. */
  function files() {
    return [
      {
        sha: "9c".repeat(20),
        filename: "src/widget.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
      },
    ];
  }

  /** List nothing. */
  function nothing() {
    return [];
  }

  servers.first.answerWith(`${repository}/branches/${mergeBranches.target}`, branch);

  serveList(servers.first, `pulls/${sampleNumber}/files`, files);

  serveList(servers.first, `pulls/${sampleNumber}/reviews`, reviews);

  serveList(servers.first, `pulls/${sampleNumber}/comments`, nothing);

  serveList(servers.first, `issues/${sampleNumber}/comments`, nothing);

  serveHead(world, mergeRevisions.head, "success");

  return world;
}

/** Record a review at the host and in the list that the inspection reads. */
function review(world: World, id: number, user: ServedReview["user"], state: string) {
  const head = world.merge.forge.tip(mergeBranches.source);

  world.merge.forge.review(changeNumber, {
    accountId: String(user.id),
    decision: state === "APPROVED" ? "approved" : "changesRequested",
  });

  world.reviews = [...world.reviews, reviewBy(id, user, state, head)];
}

/** Grant the actor the read of the repository. */
function readFacts() {
  const context = {
    actorId,
    projectId,
    stageId,
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId,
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

/** Identify the caller of every request to the host. */
function caller() {
  return {
    actorId,
    projectId,
    facts: Effect.succeed(readFacts()),
  };
}

/** Resolve the facts of an approval, as the actor or the approver sees them. */
function approvalFacts(
  scope: Authority["scope"],
  callerRole: "operator" | "approver",
  role: World["role"],
) {
  const context = {
    actorId: scope.actorId,
    projectId: scope.projectId,
    stageId: scope.stageId,
    environment: scope.environment,
  };

  return {
    caller: {
      actorId: callerRole === "operator" ? scope.actorId : scope.approverId,
      projectId: scope.projectId,
      role: callerRole,
    },
    live: scope,
    access: {
      ...context,
      action: scope.action,
      resource: {
        projectId: scope.projectId,
        target: scope.target,
      },
      lineage: [
        {
          ...context,
          target: scope.target,
          role,
        },
      ],
      tools: [scope.action],
    },
  };
}

/** Supply the services of the trusted host for one world. */
function servicesFor(world: World, changes: Partial<MergeServices> = {}): MergeServices {
  const { merge } = world;

  const adoption = merge.adoption(projectId);

  /** Read the current facts for the approval. */
  function current() {
    if (world.scope === null) {
      return Effect.die(Error("No approval was requested"));
    }

    return Effect.succeed(approvalFacts(world.scope, "operator", world.role));
  }

  /** Confirm that the caller still reads the saved repository. */
  function read(saved: RepositoryBinding) {
    return Effect.succeed({
      actorId,
      projectId,
      repository: saved,
    });
  }

  return {
    store: hostOperationStore,
    write: Effect.suspend(current),
    read,
    host: merge.host,
    caller,
    providers: new Map([[adoption.adapter, merge.provider]]),
    readers: new Map([[adoption.adapter, githubChanges(merge.instance)]]),
    adoptions: [adoption],
    ...changes,
  };
}

/** Save the repository or the change behind a reference, as a journal would. */
function saved(world: World, reference: Reference) {
  return Effect.map(
    lookupRepository(world.merge.host, {
      ...caller(),
      stage: stageId,
      reference,
      required: [],
      optional: [],
    }),
    /** Decode the saved form. */
    function decodeSaved(found) {
      return S.decodeUnknownSync(RepositoryBinding)(JSON.parse(JSON.stringify(found)));
    },
  );
}

/** Ask to merge the change into `main`, with a chosen method. */
const previewRequest = Effect.fn(function* (
  world: World,
  method: PreviewRequest["method"] = "merge",
) {
  const destination = yield* saved(world, {
    kind: "alias",
    alias: firstSite.alias,
  });

  const instance = world.merge.host.directory.instances.get(firstSite.instance);

  const source = yield* saved(world, {
    kind: "link",
    url: `${instance?.webOrigin}/${mergeSite.path.join("/")}/pull/${sampleNumber}`,
  });

  return {
    projectId,
    actorId,
    requestId: "REQUEST-merge",
    runId: "RUN-a",
    source,
    destination,
    method,
    message: {
      title: "Merge the change",
      message: "Reviewed and checked.",
    },
  } satisfies PreviewRequest;
});

/** Approve terms of one preview, with some terms replaced, and consume the approval. */
const approve = Effect.fn(function* (
  world: World,
  preview: Effect.Success<ReturnType<typeof previewMerge>>,
  changes: object = {},
) {
  const { terms } = preview;

  if (terms === null) {
    return yield* Effect.die(Error("The preview gives no terms"));
  }

  const { scope } = yield* decodeApproval({
    event: "request",
    scope: {
      projectId,
      requestId: "REQUEST-merge",
      approvalId: "APPROVAL-merge",
      actorId,
      approverId: "ACTOR-lead",
      action: terms.action,
      stageId,
      environment: "preview",
      target: terms.target,
      candidate: terms.candidate,
      policy: "policy-1",
      inputDigest: terms.inputDigest,
      expiresAt: Date.UTC(2099, 0, 1),
      ...changes,
    },
  });

  world.scope = scope;

  yield* decideApproval(
    {
      event: "request",
      scope,
    },
    Effect.succeed(approvalFacts(scope, "operator", "implementer")),
  );

  const decision = yield* decideApproval(
    {
      event: "approve",
      scope,
    },
    Effect.succeed(approvalFacts(scope, "approver", "implementer")),
  );

  if (decision.operationId === undefined) {
    return yield* Effect.die(Error("The approval was not consumed"));
  }

  return {
    scope,
    grant: decision.operationId,
  } satisfies Authority;
});

/** Preview the ready change under the recorded decisions and approve exactly what it shows. */
const approved = Effect.fn(function* (
  world: World,
  changes: object = {},
  adoptions: Decisions = [world.merge.adoption(projectId)],
) {
  const request = yield* previewRequest(world);

  const preview = yield* previewMerge(
    request,
    servicesFor(world, {
      adoptions,
    }),
  );

  const { candidate } = preview;

  if (candidate === null) {
    return yield* Effect.die(Error(`The preview refused: ${preview.reason}`));
  }

  const authority = yield* approve(world, preview, changes);

  return {
    request: {
      ...request,
      candidate,
    } satisfies Request,
    authority,
  };
});

/** Name what a merge call tells and how many writes reached the host. */
function outcomeOf(world: World, receipt: Effect.Success<ReturnType<typeof mergeChange>>) {
  return {
    result: receipt.result,
    reason: receipt.reason,
    merged: receipt.merge !== null,
    writes: world.merge.forge.merges().length,
  };
}

const publishedOnce = {
  result: "published",
  reason: null,
  merged: true,
  writes: 1,
};

/** Expect a refusal before any write. */
function unsent(reason: string) {
  return {
    result: "refused",
    reason,
    merged: false,
    writes: 0,
  };
}

/** Keep the host as it was approved. */
function keep() {}

/** Describe the receipt of a stored merge that a withdrawn decision stopped. */
const refusedAsStored = {
  result: "refused",
  reason: "notAdopted",
  operationId: null,
  stored: true,
};

/** Read the state of every stored operation. */
function* readStates() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`SELECT state FROM tessera_host_operations`;
}

const storedStates = Effect.gen(readStates);

postgresSuite(
  "merge of an approved change",
  /** Run every scenario against a fresh database and a fresh host. */
  function verifyMerge({ database }) {
    beforeEach(
      /** Install the schema. */
      async function installSchema() {
        await database().runPromise(migrate);
      },
    );

    /** Run a scenario in a new world. */
    function inWorld<A, E>(
      scenario: (world: World) => Effect.Effect<A, E, Effect.Services<ReturnType<typeof approve>>>,
    ) {
      /** Build the world behind the fresh servers. */
      function runScenario(servers: Servers) {
        return scenario(openWorld(servers));
      }

      return database().runPromise(Effect.scoped(Effect.flatMap(repositoryServers(), runScenario)));
    }

    /** Approve the ready change, change the world and call the merge once. */
    function mergeAfter(change: (world: World) => void, changes: Partial<MergeServices> = {}) {
      return inWorld(
        Effect.fn(
          /** Apply the change between the approval and the call. */
          function* mergeOnce(world: World) {
            const { request, authority } = yield* approved(world);

            change(world);

            const receipt = yield* mergeChange(request, authority, servicesFor(world, changes));

            return outcomeOf(world, receipt);
          },
        ),
      );
    }

    test(
      "publishes one marked merge commit with the tree of the head",
      /** Compare the receipt and the sent mark with the host. */
      async function publishMerge() {
        const observed = await inWorld(
          Effect.fn(
            /** Merge once. */
            function* mergeOnce(world: World) {
              const { request, authority } = yield* approved(world);

              const receipt = yield* mergeChange(request, authority, servicesFor(world));

              const [write] = world.merge.forge.merges();

              return {
                ...outcomeOf(world, receipt),
                merge: receipt.merge,
                marked: write?.body.includes(`Tessera-Operation: ${receipt.operationId}`),
                tip: world.merge.forge.tip(mergeBranches.target),
              };
            },
          ),
        );

        expect(observed).toStrictEqual({
          ...publishedOnce,
          merge: {
            revision: observed.tip,
            tree: sha256(`tree of ${mergeRevisions.head}`).slice(0, 40),
          },
          marked: true,
          tip: observed.tip,
        });
      },
    );

    test(
      "gives the same receipt again without a second write",
      /** Repeat the same request. */
      async function repeatMerge() {
        const observed = await inWorld(
          Effect.fn(
            /** Merge twice. */
            function* mergeTwice(world: World) {
              const { request, authority } = yield* approved(world);

              const first = yield* mergeChange(request, authority, servicesFor(world));

              const second = yield* mergeChange(request, authority, servicesFor(world));

              return {
                first,
                second,
                writes: world.merge.forge.merges().length,
              };
            },
          ),
        );

        expect(observed).toStrictEqual({
          first: observed.first,
          second: observed.first,
          writes: 1,
        });
      },
    );

    test(
      "names the candidate and the support of every method before an approval",
      /** Read the preview of the ready change. */
      async function previewReady() {
        const observed = await inWorld(
          Effect.fn(
            /** Preview once. */
            function* previewOnce(world: World) {
              const request = yield* previewRequest(world);

              const { reason, candidate, support } = yield* previewMerge(
                request,
                servicesFor(world),
              );

              return {
                reason,
                candidate,
                support,
                writes: world.merge.forge.merges().length,
              };
            },
          ),
        );

        expect(observed).toStrictEqual({
          reason: null,
          candidate: {
            change: changeNumber,
            head: mergeRevisions.head,
            targetBranch: mergeBranches.target,
            targetTip: mergeRevisions.target,
            method: "merge",
            rulesDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
            reviews: ["5101"],
          },
          support: [
            {
              method: "merge",
              reason: null,
            },
            {
              method: "squash",
              reason: "notAdopted",
            },
            {
              method: "rebase",
              reason: "notAdopted",
            },
            {
              method: "fastForward",
              reason: "notAdopted",
            },
            {
              method: "queue",
              reason: "queue",
            },
          ],
          writes: 0,
        });
      },
    );

    test.each([
      {
        method: "merge",
        reason: null,
      },
      {
        method: "squash",
        reason: "notAdopted",
      },
      {
        method: "rebase",
        reason: "notAdopted",
      },
      {
        method: "fastForward",
        reason: "notAdopted",
      },
      {
        method: "queue",
        reason: "queue",
      },
    ] as const)(
      "previews the method $method with the reason $reason and no write",
      /** Ask for one method. */
      async function previewMethod({ method, reason }) {
        const observed = await inWorld(
          Effect.fn(
            /** Preview once. */
            function* previewOnce(world: World) {
              const request = yield* previewRequest(world, method);

              const preview = yield* previewMerge(request, servicesFor(world));

              return {
                reason: preview.reason,
                writes: world.merge.forge.merges().length,
              };
            },
          ),
        );

        expect(observed).toStrictEqual({
          reason,
          writes: 0,
        });
      },
    );

    test(
      "refuses a merge without a recorded decision",
      /** Remove the decisions after the approval. */
      async function refuseUnadopted() {
        const observed = await mergeAfter(keep, {
          adoptions: [],
        });

        expect(observed).toStrictEqual(unsent("notAdopted"));
      },
    );

    /** Withdraw every decision. */
    function withdrawAll(decisions: Decisions) {
      replaceDecisions(decisions, []);
    }

    /** Record other decisions in place of the present ones. */
    function recordedInstead(build: (world: World) => Decisions): DecisionChange {
      /** Build them for the world and put them into the list. */
      function record(decisions: Decisions, world: World) {
        replaceDecisions(decisions, build(world));
      }

      return record;
    }

    /** Change the terms of the recorded object itself, which stays in the list. */
    function changeInPlace([recorded]: Decisions) {
      if (recorded === undefined) {
        throw Error("No decision is recorded");
      }

      Object.assign(recorded, {
        approvals: 2,
      });
    }

    /** Record a decision equal to the first one. */
    function equalDecision({ merge }: World): Decisions {
      return [merge.adoption(projectId)];
    }

    /** Record the first decision with some of its terms changed. */
    function changedDecision(changes: Parameters<MergeHost["adoption"]>[1]) {
      /** Build the changed decision for one world. */
      function later({ merge }: World): Decisions {
        return [merge.adoption(projectId, changes)];
      }

      return later;
    }

    /** Record the first decision together with one for another branch. */
    function addedDecision({ merge }: World): Decisions {
      return [
        merge.adoption(projectId),
        merge.adoption(projectId, {
          targetBranch: "release",
        }),
      ];
    }

    /** Identify the caller and change the decisions before its facts resolve. */
    function changingCaller(change: () => void) {
      /** Change before the facts of one request to the host. */
      function beforeFacts() {
        return Effect.sync(change);
      }

      return callerSteppingBeforeFacts(caller, beforeFacts);
    }

    /** Give the decision that the world supplies, which requires one check. */
    function adoptPlain({ merge }: World): Decisions[number] {
      return merge.adoption(projectId);
    }

    /** Require a second check at the host, pass it for the head and give the decision for both. */
    function adoptAudited(world: World): Decisions[number] {
      const { forge, adoption } = world.merge;

      serveHead(world, mergeRevisions.head, "success", [mergeCheck.name, auditCheck.name]);

      forge.report(mergeRevisions.head, {
        ...auditCheck,
        conclusion: "success",
      });

      forge.rule({
        checks: [mergeCheck, auditCheck],
      });

      return adoption(projectId, {
        checks: auditedChecks,
      });
    }

    /** Describe a call that is denied without a receipt, with the writes that reached the host. */
    function deniedMerge(denied: HostDenied["reason"], writes: number) {
      return {
        denied,
        writes,
      };
    }

    /** Describe how the decisions of a merge move around its reservation. */
    type ReservationCourse = {
      /** Prepare the world and give the decision that the merge is approved under. */
      readonly adopt: (world: World) => Decisions[number];

      /** Change the decisions after the reservation. A repeated run changes no term. */
      readonly change: DecisionChange;

      /** Change the decisions between the two calls. */
      readonly between: DecisionChange;
    };

    /**
     * Merge while the decisions change after the reservation, which the first request for access
     * facts follows, and call the merge again.
     */
    function mergeAcrossReservation({ adopt, change, between }: ReservationCourse) {
      return inWorld(
        Effect.fn(
          /** Call twice with the same request and approval. */
          function* mergeTwice(world: World) {
            const decisions: Decisions = [adopt(world)];

            const { request, authority } = yield* approved(world, {}, decisions);

            /** Change the recorded decisions. */
            function changeNow() {
              change(decisions, world);
            }

            const services = servicesFor(world, {
              adoptions: decisions,
              caller: changingCaller(changeNow),
            });

            const first = yield* mergeChange(request, authority, services);

            const firstOutcome = outcomeOf(world, first);

            const rows = yield* storedStates;

            between(decisions, world);

            /** Name what the second call tells. */
            function describe(receipt: typeof first) {
              return outcomeOf(world, receipt);
            }

            /** Name why the second call has no receipt. */
            function describeDenial({ reason }: HostDenied) {
              return Effect.succeed(deniedMerge(reason, world.merge.forge.merges().length));
            }

            const second = yield* mergeChange(
              request,
              authority,
              servicesFor(world, {
                adoptions: decisions,
              }),
            ).pipe(Effect.map(describe), Effect.catchTag("HostDenied", describeDenial));

            return {
              first,
              firstOutcome,
              rows,
              second,
            };
          },
        ),
      );
    }

    /** Require a refusal of a stored operation that nothing sent and that stays recorded. */
    function expectRecordedRefusal(observed: Awaited<ReturnType<typeof mergeAcrossReservation>>) {
      // The merge names a disabled write `notAdopted`, as `refuseUnadopted` shows.
      expect(observed.first).toMatchObject(refusedAsStored);

      expect(observed.firstOutcome.writes).toBe(0);

      expect(observed.rows).toMatchObject([
        {
          state: "recorded",
        },
      ]);
    }

    /** Require a stored operation that nothing sent, and one merge by the second call. */
    function expectStoredThenMerged(observed: Awaited<ReturnType<typeof mergeAcrossReservation>>) {
      expectRecordedRefusal(observed);

      expect(observed.second).toStrictEqual(publishedOnce);
    }

    /** Require a stored operation that nothing sent and a second call that counts as another write. */
    function expectStoredThenConflict(
      observed: Awaited<ReturnType<typeof mergeAcrossReservation>>,
    ) {
      expectRecordedRefusal(observed);

      expect(observed.second).toStrictEqual(deniedMerge("conflict", 0));
    }

    /** Require one published merge by the first call. */
    function expectMergedAtOnce(observed: Awaited<ReturnType<typeof mergeAcrossReservation>>) {
      expect(observed.firstOutcome).toStrictEqual(publishedOnce);
    }

    test(
      "names a decision withdrawn after the reservation and merges once it is back",
      /** The same command sends the stored operation under the same approval. */
      async function nameWithdrawnDecision() {
        const observed = await mergeAcrossReservation({
          adopt: adoptPlain,
          change: withdrawAll,
          between: recordedInstead(equalDecision),
        });

        expectStoredThenMerged(observed);
      },
    );

    // `mergeUnderEqualDecisionAfterReservation` records an equal decision at the same moment, so it
    // is the control of the next three tests.
    test(
      "names a decision that asks for two approvals after the reservation and merges once the first is back",
      /** The stored operation waits for the terms that it was planned under. */
      async function nameStricterDecision() {
        const observed = await mergeAcrossReservation({
          adopt: adoptPlain,
          change: recordedInstead(
            changedDecision({
              approvals: 2,
            }),
          ),
          between: recordedInstead(equalDecision),
        });

        expectStoredThenMerged(observed);
      },
    );

    test(
      "names a decision that drops resolved discussions after the reservation and merges once under it",
      /** A later call plans again, under the decision that is recorded then. */
      async function nameLooserDecision() {
        const observed = await mergeAcrossReservation({
          adopt: adoptPlain,
          change: recordedInstead(
            changedDecision({
              resolvedDiscussions: false,
            }),
          ),
          between: keep,
        });

        expectStoredThenMerged(observed);
      },
    );

    test(
      "names a decision that requires one check less after the reservation and denies the same request under it",
      /** The stored merge names a check that the new plan lacks, so the request ID is taken. */
      async function nameDecisionWithoutApprovedCheck() {
        const observed = await mergeAcrossReservation({
          adopt: adoptAudited,
          // The decision of the world requires one check less than the audited one.
          change: recordedInstead(equalDecision),
          between: keep,
        });

        expectStoredThenConflict(observed);
      },
    );

    test.each([
      {
        checks: "one check",
        adopt: adoptPlain,
        change: recordedInstead(equalDecision),
      },
      {
        checks: "two checks",
        adopt: adoptAudited,
        change: recordedInstead(
          changedDecision({
            checks: auditedChecks,
          }),
        ),
      },
    ])(
      "merges once when an equal decision that requires $checks is recorded after the reservation",
      /** An equal decision changes nothing about the merge. */
      async function mergeUnderEqualDecisionAfterReservation({ adopt, change }) {
        const observed = await mergeAcrossReservation({
          adopt,
          change,
          between: keep,
        });

        expectMergedAtOnce(observed);
      },
    );

    /** Merge while the decisions change between the mark and the sender. */
    function mergeAcrossMark(change: DecisionChange) {
      return inWorld(
        Effect.fn(
          /** Merge once with decisions that change behind the mark. */
          function* mergeOnce(world: World) {
            const { request, authority } = yield* approved(world);

            const decisions: Decisions = [world.merge.adoption(projectId)];

            /** Change the recorded decisions. */
            function changeNow() {
              change(decisions, world);
            }

            const services = servicesFor(world, {
              adoptions: decisions,
              store: storeAfterMark(Effect.sync(changeNow)),
            });

            const receipt = yield* mergeChange(request, authority, services);

            return {
              receipt,
              outcome: outcomeOf(world, receipt),
              writes: world.merge.forge.merges().length,
              rows: yield* storedStates,
            };
          },
        ),
      );
    }

    /** Require a refusal of a stored operation that nothing sent after its mark. */
    function expectUnsentAfterMark(observed: Awaited<ReturnType<typeof mergeAcrossMark>>) {
      expectUnsentRefusal(observed.writes, observed.receipt, observed.rows, "notAdopted");

      expect(observed.receipt).toMatchObject({
        stored: true,
      });
    }

    test(
      "sends no merge whose decision is withdrawn right after the mark and says it is stored",
      /** The route is judged again before the sender starts, which leaves the operation stored. */
      async function nameDecisionWithdrawnAfterMark() {
        const observed = await mergeAcrossMark(withdrawAll);

        expectUnsentAfterMark(observed);
      },
    );

    // `mergeUnderEqualDecisionAfterMark` records an equal decision at the same moment, so it is the
    // control of this test.
    test(
      "sends no merge when the decision asks for two approvals right after the mark",
      /** The call was planned under one approval, so the stricter terms stop it. */
      async function refuseStricterDecisionAfterMark() {
        const observed = await mergeAcrossMark(
          recordedInstead(
            changedDecision({
              approvals: 2,
            }),
          ),
        );

        expectUnsentAfterMark(observed);
      },
    );

    /** Require one published merge although the list was replaced behind the mark. */
    function expectMergedAfterMark(observed: Awaited<ReturnType<typeof mergeAcrossMark>>) {
      expect(observed.outcome).toStrictEqual(publishedOnce);
    }

    test(
      "merges once when an equal decision is recorded right after the mark",
      /** An equal decision changes nothing about the merge. */
      async function mergeUnderEqualDecisionAfterMark() {
        const observed = await mergeAcrossMark(recordedInstead(equalDecision));

        expectMergedAfterMark(observed);
      },
    );

    /** Merge and change the recorded decisions right after the last check passed. */
    function mergeAcrossLastCheck(change: DecisionChange) {
      return inWorld(
        Effect.fn(
          /** Merge once with decisions that change behind the last check. */
          function* mergeOnce(world: World) {
            const { request, authority } = yield* approved(world);

            const decisions: Decisions = [world.merge.adoption(projectId)];

            /** Change the recorded decisions from now on. */
            function changeNow() {
              change(decisions, world);
            }

            const { store, countChecks } = countingStore(checkThenChange, changeNow, authority);

            const services = servicesFor(world, {
              adoptions: decisions,
              store,
            });

            const receipt = yield* mergeChange(request, authority, services);

            return {
              passedChecks: countChecks(),
              receipt,
              outcome: outcomeOf(world, receipt),
              rows: yield* storedStates,
            };
          },
        ),
      );
    }

    /** Require a refusal with nothing sent and a stored operation that is absent. */
    function expectAbsentRefusal(
      observed: Pick<
        Awaited<ReturnType<typeof mergeAcrossLastCheck>>,
        /** Receive what the call answered. */
        | "receipt"
        /** Receive what reached the host. */
        | "outcome"
        /** Receive the stored states. */
        | "rows"
      >,
    ) {
      expect(observed).toMatchObject({
        receipt: refusedAsStored,
        outcome: unsent("notAdopted"),
        rows: [
          {
            state: "absent",
          },
        ],
      });
    }

    /** Require one passed check, nothing sent and a stored operation that is absent. */
    function expectUnsentAfterPassedCheck(
      observed: Awaited<ReturnType<typeof mergeAcrossLastCheck>>,
    ) {
      expect(observed.passedChecks).toBe(1);

      expectAbsentRefusal(observed);
    }

    /** Require one passed check and exactly one published merge. */
    function expectMergedOnce(observed: Awaited<ReturnType<typeof mergeAcrossLastCheck>>) {
      expect(observed).toMatchObject({
        passedChecks: 1,
        outcome: publishedOnce,
      });
    }

    test(
      "names a decision withdrawn after the last check passed and sends no merge",
      /** The decisions are read again before the merge leaves. */
      async function refuseDecisionWithdrawnAfterLastCheck() {
        const observed = await mergeAcrossLastCheck(withdrawAll);

        expectUnsentAfterPassedCheck(observed);
      },
    );

    // `refuseDecisionWithdrawnAfterLastCheck` withdraws the decision at the same moment, so it is
    // the control of this test.
    test(
      "merges once when an equal decision is recorded after the last check passed",
      /** An equal decision changes nothing about the merge. */
      async function mergeUnderEqualDecision() {
        const observed = await mergeAcrossLastCheck(recordedInstead(equalDecision));

        expectMergedOnce(observed);
      },
    );

    // `mergeUnderEqualDecision` records an equal decision at the same moment, so it is the control of
    // these rows.
    test.each([
      {
        change: "asks for two approvals",
        changes: {
          approvals: 2,
        },
      },
      {
        change: "no longer asks for resolved discussions",
        changes: {
          resolvedDiscussions: false,
        },
      },
      {
        change: "requires one more check",
        changes: {
          checks: auditedChecks,
        },
      },
    ] as const)(
      "sends no merge when the decision $change after the last check passed",
      /** The approval and the checks used the earlier terms. */
      async function refuseChangedDecision({ changes }) {
        const observed = await mergeAcrossLastCheck(recordedInstead(changedDecision(changes)));

        expectUnsentAfterPassedCheck(observed);
      },
    );

    // `mergeUnderEqualDecision` is the control of this test.
    test(
      "sends no merge when the recorded decision is changed in place after the last check passed",
      /** The same object in the list asks for more than the checks used. */
      async function refuseDecisionChangedInPlace() {
        const observed = await mergeAcrossLastCheck(changeInPlace);

        expectUnsentAfterPassedCheck(observed);
      },
    );

    // Control of `refuseChangedDecision`: a decision that does not cover this merge changes nothing.
    test(
      "merges once when a decision for another branch is added after the last check passed",
      /** The decision of this merge stays as it was. */
      async function mergeUnderAddedDecision() {
        const observed = await mergeAcrossLastCheck(recordedInstead(addedDecision));

        expectMergedOnce(observed);
      },
    );

    /** Merge and change the recorded decisions while the host answers a read of the checks. */
    function mergeAcrossCheckRead(change: DecisionChange) {
      return inWorld(
        Effect.fn(
          /** Merge once with decisions that change behind the mark and before the last check. */
          function* mergeOnce(world: World) {
            const { request, authority } = yield* approved(world);

            const decisions: Decisions = [world.merge.adoption(projectId)];

            let changes = 0;

            /** Change the recorded decisions, then answer the read with the passed check. */
            function changeThenAnswer() {
              change(decisions, world);

              changes += 1;

              return shownCheckRuns(mergeRevisions.head, "success");
            }

            // The preview reads the same route, so the reply is installed behind the approval.
            world.server.answerWith(checkRunsRoute(mergeRevisions.head), changeThenAnswer);

            const services = servicesFor(world, {
              adoptions: decisions,
            });

            const receipt = yield* mergeChange(request, authority, services);

            return {
              changes,
              receipt,
              outcome: outcomeOf(world, receipt),
              rows: yield* storedStates,
            };
          },
        ),
      );
    }

    /** Require a change during the read, nothing sent and a stored operation that is absent. */
    function expectUnsentAfterCheckRead(
      observed: Awaited<ReturnType<typeof mergeAcrossCheckRead>>,
    ) {
      expect(observed.changes).toBeGreaterThan(0);

      expectAbsentRefusal(observed);
    }

    // `mergeUnderEqualDecisionAcrossCheckRead` records an equal decision at the same moment, so it
    // is the control of these rows.
    test.each([
      {
        difference: "is withdrawn",
        change: withdrawAll,
      },
      {
        difference: "is replaced by one that asks for two approvals",
        change: recordedInstead(
          changedDecision({
            approvals: 2,
          }),
        ),
      },
      {
        difference: "is changed in place to ask for two approvals",
        change: changeInPlace,
      },
    ])(
      "sends no merge when the decision $difference while the host answers a read of the checks",
      /** The checks began under the earlier terms. */
      async function refuseDecisionChangedDuringCheckRead({ change }) {
        const observed = await mergeAcrossCheckRead(change);

        expectUnsentAfterCheckRead(observed);
      },
    );

    /** Require a change during the read and still one published merge. */
    function expectMergedAfterCheckRead(
      observed: Awaited<ReturnType<typeof mergeAcrossCheckRead>>,
    ) {
      expect(observed.changes).toBeGreaterThan(0);

      expect(observed.outcome).toStrictEqual(publishedOnce);
    }

    test(
      "merges once when an equal decision is recorded while the host answers a read of the checks",
      /** An equal decision changes nothing about the merge. */
      async function mergeUnderEqualDecisionAcrossCheckRead() {
        const observed = await mergeAcrossCheckRead(recordedInstead(equalDecision));

        expectMergedAfterCheckRead(observed);
      },
    );

    /** Merge once under a watched last check. */
    const mergeWatched = Effect.fn(function* (world: World) {
      const { request, authority } = yield* approved(world);

      /** Count the merges that have arrived. */
      function countWrites() {
        return world.merge.forge.merges().length;
      }

      const watched = watchLastCheck(caller, authority, countWrites);

      const services = servicesFor(world, {
        store: watched.store,
        caller: watched.caller,
      });

      const receipt = yield* mergeChange(request, authority, services);

      return {
        outcome: outcomeOf(world, receipt),
        seen: watched.seen(),
      };
    });

    /** Require one published merge whose approval was asked behind the last access facts. */
    function expectMergeCheckedLast(observed: Effect.Success<ReturnType<typeof mergeWatched>>) {
      expect(observed.outcome).toStrictEqual(publishedOnce);

      expectCheckedLast(observed.seen);
    }

    test(
      "asks for the approval of a merge behind the last access facts",
      /** A check that runs before the request that writes has a read of the facts behind it. */
      async function checkMergeLast() {
        const observed = await inWorld(mergeWatched);

        expectMergeCheckedLast(observed);
      },
    );

    test.each([
      {
        difference: "nothing",
        change: keep,
        expected: publishedOnce,
      },
      {
        difference: "another head with its own approval and checks",
        /** Push and make the new head ready. */
        change: function moveHead(world: World) {
          const head = world.merge.forge.push(changeNumber);

          serveHead(world, head, "success");

          world.merge.forge.report(head, {
            ...mergeCheck,
            conclusion: "success",
          });

          review(world, 5102, accounts.reviewer, "APPROVED");
        },
        expected: unsent("moved"),
      },
      {
        difference: "another tip of the target",
        /** Continue the target. */
        change: function moveTip(world: World) {
          world.merge.forge.advance(mergeBranches.target);
        },
        expected: unsent("behind"),
      },
      {
        difference: "another rule",
        /** Permit one more method. */
        change: function changeRule(world: World) {
          world.merge.forge.rule({
            methods: ["merge", "squash"],
          });
        },
        expected: unsent("moved"),
      },
      {
        difference: "a new review",
        /** Add a second approval. */
        change: function addReview(world: World) {
          review(world, 5102, accounts.automation, "APPROVED");
        },
        expected: unsent("moved"),
      },
      {
        difference: "a withdrawn approval",
        /** Let the reviewer ask for changes. */
        change: function withdraw(world: World) {
          review(world, 5102, accounts.reviewer, "CHANGES_REQUESTED");
        },
        expected: unsent("review"),
      },
      {
        difference: "a check that turned red",
        /** Fail the check of the head. */
        change: function failCheck(world: World) {
          serveHead(world, mergeRevisions.head, "failure");

          world.merge.forge.report(mergeRevisions.head, {
            ...mergeCheck,
            conclusion: "failure",
          });
        },
        expected: unsent("checks"),
      },
      {
        difference: "an account that can bypass",
        /** Allow a bypass. */
        change: function allowBypass(world: World) {
          world.merge.forge.rule({
            bypass: "always",
          });
        },
        expected: unsent("bypass"),
      },
      {
        difference: "an unreadable ruleset",
        /** Refuse the ruleset. */
        change: function hideRuleset(world: World) {
          world.server.answer(`${repository}/rulesets/8800001`, refusal(404));
        },
        expected: unsent("bypass"),
      },
      {
        difference: "no up-to-date rule",
        /** Permit a head without the tip. */
        change: function unpin(world: World) {
          world.merge.forge.rule({
            upToDate: false,
          });
        },
        expected: unsent("targetUnpinned"),
      },
      {
        difference: "a required check missing at the host",
        /** Require another check only. */
        change: function replaceCheck(world: World) {
          world.merge.forge.rule({
            checks: [
              {
                name: "other",
                producerId: mergeCheck.producerId,
              },
            ],
          });
        },
        expected: unsent("rules"),
      },
      {
        difference: "a merge by somebody else",
        /** Merge outside Tessera. */
        change: function mergeElsewhere(world: World) {
          world.merge.forge.mergeByHand(changeNumber, String(accounts.author.id));
        },
        expected: unsent("mergedElsewhere"),
      },
      {
        difference: "a withdrawn grant",
        /** Leave the actor with a read role. */
        change: function withdrawGrant(world: World) {
          world.role = "reviewer";
        },
        expected: unsent("forbidden"),
      },
    ])(
      "answers $difference after the approval",
      /** Call the merge after the difference. */
      async function mergeChanged({ change, expected }) {
        const observed = await mergeAfter(change);

        expect(observed).toStrictEqual(expected);
      },
    );

    const rejected = {
      result: "refused",
      reason: "rejected",
      merged: false,
      writes: 1,
    };

    const unproven = {
      result: "uncertain",
      reason: null,
      merged: false,
      writes: 1,
    };

    test.each([
      {
        race: "nothing",
        step: keep,
        expected: publishedOnce,
      },
      {
        race: "a new head",
        /** Push while the merge arrives. */
        step: function pushHead(world: World) {
          world.merge.forge.push(changeNumber);
        },
        expected: rejected,
      },
      {
        race: "a new tip of the target",
        /** Continue the target while the merge arrives. */
        step: function moveTip(world: World) {
          world.merge.forge.advance(mergeBranches.target);
        },
        expected: rejected,
      },
      {
        race: "a merge onto a tip that changes the tree",
        /** Drop the rule and continue the target. */
        step: function changeTree(world: World) {
          world.merge.forge.rule({
            upToDate: false,
          });

          world.merge.forge.advance(mergeBranches.target);
        },
        expected: unproven,
      },
      {
        race: "a withdrawn grant",
        /** Withdraw the role after the write left. */
        step: function withdrawGrant(world: World) {
          world.role = "reviewer";
        },
        expected: publishedOnce,
      },
    ])(
      "reports the write that meets $race",
      /** Change the host when the merge arrives. */
      async function mergeRacing({ step, expected }) {
        const observed = await mergeAfter(
          /** Arm the step. */
          function arm(world) {
            world.merge.forge.onMerge(
              /** Run the step for this world. */
              function run() {
                step(world);
              },
            );
          },
        );

        expect(observed).toStrictEqual(expected);
      },
    );

    test.each([
      {
        difference: "another second parent",
        /** Join another head. */
        distort: function replaceHead(shown: MergeCommit): MergeCommit {
          return {
            ...shown,
            parents: [...shown.parents.slice(0, 1), "f".repeat(40)],
          };
        },
        expected: unproven,
      },
      {
        difference: "no mark of the operation",
        /** Show the message of a merge by hand. */
        distort: function removeMark(shown: MergeCommit): MergeCommit {
          return {
            ...shown,
            message: "Merge the change",
          };
        },
        expected: unproven,
      },
      {
        difference: "another first parent and the same tree",
        /** Continue another tip, which the host required the head to contain. */
        distort: function replaceTip(shown: MergeCommit): MergeCommit {
          return {
            ...shown,
            parents: ["f".repeat(40), ...shown.parents.slice(1)],
          };
        },
        expected: publishedOnce,
      },
    ])(
      "judges an accepted merge commit with $difference",
      /** Merge once and show another commit than the host holds. */
      async function judgeCommit({ distort, expected }) {
        const observed = await inWorld(
          Effect.fn(
            /** Merge with a distorted proof. */
            function* mergeOnce(world: World) {
              const { request, authority } = yield* approved(world);

              const { provider } = world.merge;

              const distorted: typeof provider = {
                ...provider,

                /** Change what the host shows of a commit. */
                commit: function commit(api, path, sha) {
                  return Effect.map(
                    provider.commit(api, path, sha),
                    /** Keep a missing commit as it is. */
                    function distortFound(found) {
                      return found && distort(found);
                    },
                  );
                },
              };

              const services = servicesFor(world, {
                providers: new Map([[firstSite.instance, distorted]]),
              });

              const receipt = yield* mergeChange(request, authority, services);

              return outcomeOf(world, receipt);
            },
          ),
        );

        expect(observed).toStrictEqual(expected);
      },
    );

    /** Lose or drop the answer of the first call, act, and call again. */
    function callTwice(mode: "lose" | "drop", between: (world: World) => void) {
      return inWorld(
        Effect.fn(
          /** Call twice with a lost answer. */
          function* mergeTwice(world: World) {
            const { request, authority } = yield* approved(world);

            world.merge.forge.control(mode);

            yield* mergeChange(request, authority, servicesFor(world));

            between(world);

            world.merge.forge.control("answer");

            const receipt = yield* mergeChange(request, authority, servicesFor(world));

            return outcomeOf(world, receipt);
          },
        ),
      );
    }

    test.each([
      {
        answer: "a lost answer of a carried out merge",
        mode: "lose",
        between: keep,
        expected: publishedOnce,
      },
      {
        answer: "a lost answer without a merge",
        mode: "drop",
        between: keep,
        expected: unproven,
      },
    ] as const)(
      "settles $answer without a second write",
      /** Ask again after the answer. */
      async function settleLost({ mode, between, expected }) {
        const observed = await callTwice(mode, between);

        expect(observed).toStrictEqual(expected);
      },
    );

    test(
      "names a merge by somebody else after a lost answer",
      /** Merge by hand between both calls. */
      async function nameOtherMerge() {
        const observed = await callTwice(
          "drop",
          /** Merge outside Tessera. */
          function mergeElsewhere(world) {
            world.merge.forge.mergeByHand(changeNumber, String(accounts.author.id));
          },
        );

        expect({
          reason: observed.reason,
          merged: observed.merged,
          writes: observed.writes,
        }).toStrictEqual({
          reason: "mergedElsewhere",
          merged: false,
          writes: 1,
        });
      },
    );

    test.each([
      {
        approval: "the merge itself",
        changes: {},
        expected: {
          published: true,
          writes: 1,
        },
      },
      {
        approval: "a repository write",
        changes: {
          action: "repository.write",
        },
        expected: {
          published: false,
          writes: 0,
        },
      },
      {
        approval: "a CI action",
        changes: {
          action: "ci.run",
        },
        expected: {
          published: false,
          writes: 0,
        },
      },
      {
        approval: "another candidate",
        changes: {
          candidate: "f".repeat(40),
        },
        expected: {
          published: false,
          writes: 0,
        },
      },
    ])(
      "uses an approval of $approval only for what it names",
      /** Approve other terms and call the merge. */
      async function mergeWithTerms({ changes, expected }) {
        const observed = await inWorld(
          Effect.fn(
            /** Merge once. */
            function* mergeOnce(world: World) {
              const { request, authority } = yield* approved(world, changes);

              const published = yield* Effect.match(
                mergeChange(request, authority, servicesFor(world)),
                {
                  /** A denial publishes nothing. */
                  onFailure: function denied() {
                    return false;
                  },

                  /** Read the result of the receipt. */
                  onSuccess: function received({ result }) {
                    return result === "published";
                  },
                },
              );

              return {
                published,
                writes: world.merge.forge.merges().length,
              };
            },
          ),
        );

        expect(observed).toStrictEqual(expected);
      },
    );
  },
);
