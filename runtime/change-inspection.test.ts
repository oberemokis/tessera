import { expect, it } from "@effect/vitest";
import { Clock, Effect, Result, Schema as S } from "effect";
import { jsonDigest } from "../digest.ts";
import { judgeChange, type GatePolicy } from "../evaluation/change-gate.ts";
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
  eventBody,
  failedJobId,
  fileCount,
  jobBody,
  logSecretMarker,
  moment,
  otherBranch,
  revisionReference,
  siblingBody,
  sourceBranch,
  syntheticCommit,
  targetBranch,
  tokenMarker,
  workflow,
  workflowBlobs,
  type ChangeServers,
  type Reply,
  type ServedRequest,
} from "./change-inspection-fixture.ts";
import {
  ChangeInspection,
  inspectChange,
  type Check,
  type Citation,
  type CommitStatus,
  type InspectionRequest,
  type Job,
  type Review,
  type Section,
  type Thread,
  type WorkflowFile,
} from "./change-inspection.ts";
import { githubChanges } from "./github-changes.ts";
import { firstSite, sampleNumber, success, type Answer } from "./repository-host-fixture.ts";
import { repositoryMeasures, type RepositoryHost } from "./repository-host.ts";

/** Describe any item that names its source. */
type Cited = {
  /** Point to the item at its host. */
  readonly citation: Citation;
};

const stage = "STAGE-review";

const proxyAddress = "http://proxy.example.test:8080";

const requiredPolicy: GatePolicy = {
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

/** Ask for the evidence about the change of the sample repository. */
function changeRequest(): InspectionRequest {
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

/** Ask for the evidence about one revision without a change. */
function revisionRequest(revision: string): InspectionRequest {
  return {
    ...changeRequest(),
    reference: revisionReference,
    revision,
  };
}

/** Limit the requests of one inspection. */
function limitedRequest(calls: number): InspectionRequest {
  const limits = {
    calls,
  };

  return {
    ...changeRequest(),
    budget: {
      limits,
      problem: inspectHostBudget(limits, stage, repositoryMeasures),
    },
  };
}

/** Hold a grant that a test can withdraw. */
function revocableGrant() {
  let granted = true;

  /** Read the current grant. */
  function currentFacts() {
    return granted
      ? Effect.succeed(grantedFacts())
      : Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );
  }

  /** Withdraw the grant for every later check. */
  function revoke() {
    granted = false;
  }

  return {
    request: {
      ...changeRequest(),
      facts: Effect.suspend(currentFacts),
    },
    revoke,
  };
}

/** Run one inspection with the GitHub reader. */
function inspection(
  servers: ChangeServers,
  request: InspectionRequest = changeRequest(),
  host: RepositoryHost = servers.host(),
) {
  return inspectChange(host, githubChanges(servers.instance), request);
}

/** Require a successful operation and return its value. */
function expectAccepted<A, E>(observed: Result.Result<A, E>) {
  expect(observed).toMatchObject({
    _tag: "Success",
  });

  return Result.getOrThrow(observed);
}

/** Require a typed refusal with the given fields. */
function expectRefusal(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: expected,
  });
}

/** Run an inspection that must succeed and return the record. */
function inspected(servers: ChangeServers, request?: InspectionRequest) {
  /** Take the record without the binding. */
  function recordOf(result: Effect.Success<ReturnType<typeof inspection>>) {
    return result.value;
  }

  /** Require success before reading the record. */
  function acceptRecord(result: Result.Result<ReturnType<typeof recordOf>, unknown>) {
    return expectAccepted(result);
  }

  return inspection(servers, request).pipe(
    Effect.map(recordOf),
    Effect.result,
    Effect.map(acceptRecord),
  );
}

/** Run an inspection that must be refused. */
function refused(operation: ReturnType<typeof inspection>, expected: object) {
  /** Compare the outcome with the expected refusal. */
  function compare(result: Result.Result<unknown, unknown>) {
    expectRefusal(result, expected);
  }

  return Effect.map(Effect.result(operation), compare);
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the given fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Reduce a part to its coverage, its reason and the number of items. */
function partOf(section: Section<unknown> | undefined) {
  return section && [section.coverage, section.reason, section.items.length];
}

/** Reduce every part of a record. */
function partsOf(record: ChangeInspection) {
  return {
    files: partOf(record.files),
    reviews: partOf(record.reviews),
    threads: partOf(record.threads),
    comments: partOf(record.comments),
    checks: partOf(record.checks),
    statuses: partOf(record.statuses),
    runs: partOf(record.runs),
    jobs: partOf(record.jobs),
  };
}

/** Describe a part that was read completely. */
function whole(count: number) {
  return ["complete", undefined, count];
}

/** Describe every part of the unchanged sample. */
function sampleParts() {
  return {
    files: whole(fileCount),
    reviews: whole(2),
    threads: whole(2),
    comments: whole(2),
    checks: whole(5),
    statuses: whole(2),
    runs: whole(1),
    jobs: whole(4),
  };
}

/** Describe every part alike, without items. */
function emptyParts(coverage: string, reason: string) {
  const empty = [coverage, reason, 0];

  return {
    files: empty,
    reviews: empty,
    threads: empty,
    comments: empty,
    checks: empty,
    statuses: empty,
    runs: empty,
    jobs: empty,
  };
}

/** Describe a sample without items, because no second look proved whose evidence was read. */
function unprovenParts(coverage: string, reason: string) {
  const empty = [coverage, reason, 0];

  return {
    files: empty,
    reviews: empty,
    threads: empty,
    comments: empty,
    checks: empty,
    statuses: empty,
    runs: empty,
    jobs: empty,
  };
}

/** Name one item by its citation. */
function idOf({ citation }: Cited) {
  return citation.id;
}

/** List the identifiers of a part in a stable order. */
function idsOf(section: Section<Cited> | undefined) {
  return section?.items.map(idOf).toSorted();
}

/** Select the requests for one route. */
function requestsFor({ api }: ChangeServers, route: string) {
  /** Compare the path alone. */
  function asksRoute(request: ServedRequest) {
    return request.route === route;
  }

  return api.requests().filter(asksRoute);
}

/** Read the requested page numbers of one route. */
function pagesOf(servers: ChangeServers, route: string) {
  /** Treat a missing number as the first page. */
  function pageOf({ query }: ServedRequest) {
    return query.page ?? "1";
  }

  return requestsFor(servers, route).map(pageOf);
}

/** Count the requests for one route. */
function timesAsked(servers: ChangeServers, route: string) {
  return requestsFor(servers, route).length;
}

/** Serve the present items as a plain list or as a list with a count. */
function serve(servers: ChangeServers, route: string, items: () => unknown[], field?: string) {
  servers.list(route, {
    items,
    ...(field === undefined
      ? {}
      : {
          field,
        }),
  });
}

/** Serve fixed items. */
function serveItems(servers: ChangeServers, route: string, items: unknown[], field?: string) {
  /** Return the same items each time. */
  function fixedItems() {
    return items;
  }

  serve(servers, route, fixedItems, field);
}

/** Serve each run under its own commit alone, as the host does. */
function serveRuns(servers: ChangeServers, head: unknown[], merge: unknown[] = []) {
  /** Select the runs of the asked commit. */
  function listedRuns({ query }: ServedRequest) {
    if (query.head_sha === commits.head) {
      return head;
    }

    return query.head_sha === commits.merge ? merge : [];
  }

  servers.list(changeRoutes.runs, {
    items: listedRuns,
    field: "workflow_runs",
  });
}

/** List the commits whose runs were asked, in the order of the requests. */
function runCommitsAsked(servers: ChangeServers) {
  /** Read the asked commit. */
  function commitOf({ query }: ServedRequest) {
    return query.head_sha;
  }

  return requestsFor(servers, changeRoutes.runs).map(commitOf);
}

/** Announce a further page at an address that must never be used. */
function nextLink(origin: string): Answer["headers"] {
  return {
    link: `<${origin}/stolen?page=9&per_page=1>; rel="next"`,
  };
}

/** Write one review. */
function reviewBody(id: number, commit: string = commits.head, state = "APPROVED") {
  return {
    id,
    user: accounts.reviewer,
    state,
    body: "",
    commit_id: commit,
    submitted_at: moment(30),
  };
}

/** Write one comment of the general conversation. */
function commentBody(id: number, body: string, user: object | null = accounts.author) {
  return {
    id,
    user,
    body,
    created_at: moment(23),
    updated_at: moment(23),
  };
}

/** Write one comment on a line of a file. */
function threadBody(id: number, minute: number, replyTo?: number) {
  return {
    id,
    ...(replyTo === undefined
      ? {}
      : {
          in_reply_to_id: replyTo,
        }),
    user: accounts.reviewer,
    body: "Synthetic remark",
    path: "src/file-3.ts",
    line: 14,
    original_line: 12,
    commit_id: commits.head,
    original_commit_id: commits.previousHead,
    created_at: moment(minute),
    updated_at: moment(minute),
  };
}

/** Write one comment on a whole file. */
function fileThreadBody() {
  return {
    ...threadBody(6204, 13),
    subject_type: "file",
    line: null,
    original_line: null,
  };
}

/** Write one commit status. */
function statusBody(id: number, state: string, creator: object | null = accounts.automation) {
  return {
    id,
    context: "deploy/preview",
    state,
    creator,
    created_at: moment(26),
    updated_at: moment(26),
  };
}

/** Write one workflow run. */
function runBody(id: number = workflow.runId, attempt = 2, event = workflow.event) {
  return {
    id,
    workflow_id: workflow.id,
    path: workflow.path,
    event,
    head_sha: commits.head,
    run_attempt: attempt,
    status: "completed",
    conclusion: "success",
    check_suite_id: apps.actions.suiteId,
  };
}

/** Write the check of the app that runs no workflow. */
function scanBody(conclusion: string | null = "success", id = 9001) {
  return checkBody({
    id,
    name: "scan",
    app: apps.scanner,
    conclusion,
  });
}

/** Write a check of the prepared merge, with an identifier of its own. */
function mergeScanBody() {
  return checkBody({
    id: 9003,
    name: "scan",
    app: apps.scanner,
    conclusion: "success",
    sha: commits.merge,
  });
}

/** Write the change of a fork that no longer exists. */
function deletedForkBody() {
  return {
    number: 7,
    state: "open",
    updated_at: moment(40),
    mergeable: true,
    merge_commit_sha: commits.merge,
    changed_files: fileCount,
    review_comments: 3,
    head: {
      sha: commits.head,
      repo: null,
    },
    base: {
      ref: targetBranch,
      sha: commits.staleTip,
      repo: {
        id: 701,
      },
    },
  };
}

/** Name the candidate of the unchanged sample. */
function sampleCandidate() {
  return {
    targetRepositoryId: "701",
    sourceRepositoryId: "702",
    head: commits.head,
    targetBranch,
    targetTip: commits.targetTip,
    comparisonBase: commits.comparisonBase,
    mergeSha: commits.merge,
  };
}

/** Name the candidate of a requested revision. */
function revisionCandidate() {
  return {
    targetRepositoryId: "701",
    sourceRepositoryId: null,
    head: commits.head,
    targetBranch: null,
    targetTip: null,
    comparisonBase: null,
    mergeSha: null,
  };
}

/** Write the change of the unchanged sample, whose fork still exists. */
function unchangedChangeBody() {
  return {
    ...deletedForkBody(),
    created_at: moment(10),
    head: {
      sha: commits.head,
      ...sourceBranch,
      repo: {
        id: 702,
      },
    },
  };
}

/** Require that a record decodes with its schema. */
function expectDecodable(record: ChangeInspection) {
  expect(Result.isSuccess(S.decodeUnknownResult(ChangeInspection)(record))).toBe(true);
}

/** Require the citation of the target repository and the kind of each item. */
function expectCited(
  section: Section<Cited> | undefined,
  kind: Citation["kind"],
  ids: readonly string[],
) {
  expect(idsOf(section)).toEqual(ids.toSorted());

  for (const { citation } of section?.items ?? []) {
    expect(citation).toMatchObject({
      instance: firstSite.instance,
      repositoryId: "701",
      kind,
    });
  }
}

/** Name the path of a changed file by its position. */
function filePath(_item: unknown, index: number) {
  return `src/file-${index}.ts`;
}

/** List the paths of all changed files. */
function filePaths() {
  return Array.from(
    {
      length: fileCount,
    },
    filePath,
  );
}

/** Require the cited items of the sample. */
function expectSampleItems(record: ChangeInspection) {
  expectCited(record.files, "file", filePaths());

  expectCited(record.reviews, "review", ["6101", "6102"]);

  expectCited(record.threads, "threadComment", ["6201", "6203"]);

  expectCited(record.comments, "comment", ["6301", "6302"]);

  expectCited(record.checks, "check", ["8101", "8102", "8201", "8202", "9001"]);

  expectCited(record.statuses, "status", ["6401", "6402"]);

  expectCited(record.runs, "run", ["8001"]);

  expectCited(record.jobs, "job", ["8101", "8102", "8201", "8202"]);
}

it.live(
  "inspect the fork's change by its link completely",
  onServers(
    Effect.fn(
      /** Every part is complete, decodable and cited. */
      function* inspectByLink(servers) {
        const record = yield* inspected(servers, {
          ...changeRequest(),
          reference: {
            kind: "link",
            url: `${servers.api.origin}/acme/widgets/pull/7`,
          },
        });

        expectDecodable(record);

        expectEqual(record.candidate, sampleCandidate());

        expectEqual(partsOf(record), sampleParts());

        expectSampleItems(record);
      },
    ),
  ),
);

it.live(
  "inspect a revision without the parts of a change",
  onServers(
    Effect.fn(
      /** The candidate names the revision alone. */
      function* inspectRevision(servers) {
        const record = yield* inspected(servers, revisionRequest(commits.head));

        expectDecodable(record);

        expectEqual(record.candidate, revisionCandidate());

        expectEqual(partsOf(record), {
          files: undefined,
          reviews: undefined,
          threads: undefined,
          comments: undefined,
          checks: whole(5),
          statuses: whole(2),
          runs: whole(1),
          jobs: whole(4),
        });
      },
    ),
  ),
);

it.live.each<[string, InspectionRequest]>([
  [
    "a change and a revision",
    {
      ...changeRequest(),
      revision: commits.head,
    },
  ],
  [
    "neither a change nor a revision",
    {
      ...changeRequest(),
      reference: revisionReference,
    },
  ],
  ["a short revision", revisionRequest("b2b2")],
  ["a revision in capitals", revisionRequest(commits.head.toUpperCase())],
])(
  "reject %s before a secret and a request",
  /** The valid revision request passes afterwards. */
  function rejectRequest([, request]) {
    return onServers(
      Effect.fn(
        /** Count what the rejected request spends. */
        function* rejectMalformed(servers) {
          yield* refused(inspection(servers, request), {
            _tag: "ReferenceRejected",
            reason: "Malformed",
          });

          expectEqual([servers.api.requests().length, servers.secretReads()], [0, 0]);

          yield* inspected(servers, revisionRequest(commits.head));
        },
      ),
    )();
  },
);

it.live.each<[string, string | null, string[]]>([
  ["swapped parents", commits.merge, [commits.head, commits.targetTip]],
  ["a parent of an earlier tip", commits.merge, [commits.staleTip, commits.head]],
  ["a third parent", commits.merge, [commits.targetTip, commits.head, commits.previousHead]],
  ["no prepared merge", null, [commits.targetTip, commits.head]],
])(
  "name no merge with %s",
  /** The exact merge of the sample is named first. */
  function refuseMerge([, merge, mergeParents]) {
    return onServers(
      Effect.fn(
        /** Change the prepared merge between two inspections. */
        function* inspectOtherMerge(servers) {
          const first = yield* inspected(servers);

          servers.update({
            merge,
            mergeParents,
          });

          const second = yield* inspected(servers);

          expectEqual([first.candidate.mergeSha, second.candidate.mergeSha], [commits.merge, null]);
        },
      ),
    )();
  },
);

/** Detect a request for any list of the evidence. */
function asksList({ route }: ServedRequest) {
  const lists: readonly string[] = [
    changeRoutes.files,
    changeRoutes.reviews,
    changeRoutes.threadComments,
    changeRoutes.comments,
    changeRoutes.checks(commits.head),
    changeRoutes.statuses(commits.head),
    changeRoutes.checks(commits.merge),
    changeRoutes.statuses(commits.merge),
    changeRoutes.runs,
    changeRoutes.jobs(1),
    changeRoutes.jobs(2),
  ];

  return lists.includes(route);
}

/** Count the requests for lists. */
function listRequests({ api }: ChangeServers) {
  return api.requests().filter(asksList).length;
}

it.live(
  "refuse a change whose fork is deleted",
  onServers(
    Effect.fn(
      /** The unchanged sample is inspected first. */
      function* refuseDeletedFork(servers) {
        yield* inspected(servers);

        const before = listRequests(servers);

        servers.api.answer(changeRoutes.change, success(deletedForkBody()));

        yield* refused(inspection(servers), {
          _tag: "RepositoryFailure",
          reason: "InvalidReport",
        });

        expectEqual(listRequests(servers), before);
      },
    ),
  ),
);

it.live(
  "compare without the files and keep a failed comparison unknown",
  onServers(
    Effect.fn(
      /** The first comparison succeeds, and the second one fails. */
      function* inspectComparison(servers) {
        const route = changeRoutes.comparison(commits.staleTip, commits.head);

        const first = yield* inspected(servers);

        expectFields(requestsFor(servers, route).at(0)?.query, {
          page: "2",
          per_page: "1",
        });

        servers.api.answer(route, {
          status: 500,
          headers: {},
          body: {},
        });

        const second = yield* inspected(servers);

        expectEqual(
          [first.candidate.comparisonBase, second.candidate.comparisonBase],
          [commits.comparisonBase, null],
        );
      },
    ),
  ),
);

it.live(
  "compare with the target commit that the change names",
  onServers(
    Effect.fn(
      /** The tip of the branch is compared only after the change names it. */
      function* compareListedTarget(servers) {
        const tipRoute = changeRoutes.comparison(commits.targetTip, commits.head);

        const older = yield* inspected(servers);

        expectFields(older.candidate, {
          targetTip: commits.targetTip,
          comparisonBase: commits.comparisonBase,
        });

        expectEqual(timesAsked(servers, tipRoute), 0);

        servers.update({
          listedTarget: commits.targetTip,
        });

        const current = yield* inspected(servers);

        expectFields(current.candidate, {
          targetTip: commits.targetTip,
          comparisonBase: commits.targetTip,
        });
      },
    ),
  ),
);

/** Require the test check of the declared workflow, as a push runs it. */
const pushTestPolicy: GatePolicy = {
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
        event: "push",
      },
    },
  ],
};

/** Require a pass of the pushed test with exactly these caveats. */
function expectPushPass(record: ChangeInspection, caveats: readonly string[]) {
  expect(judgeChange(record, pushTestPolicy)).toMatchObject({
    status: "passed",
    sha: commits.head,
    caveats,
  });
}

it.live(
  "report an unverified workflow only while its file is unread at the target tip",
  onServers(
    Effect.fn(
      /** The files are compared with an older target, which the workflow files do not depend on. */
      function* judgeOlderTarget(servers) {
        serveRuns(servers, [runBody(workflow.runId, 2, "push")]);

        servers.update({
          workflowBlobs: {
            [commits.head]: workflowBlobs.present,
            [commits.merge]: workflowBlobs.present,
          },
        });

        const unread = yield* inspected(servers);

        expectPushPass(unread, ["workflowUnverified"]);

        servers.update({
          workflowBlobs: blobsAt(workflowBlobs.present),
        });

        const older = yield* inspected(servers);

        expectPushPass(older, []);

        servers.update({
          listedTarget: commits.targetTip,
        });

        const current = yield* inspected(servers);

        expectPushPass(current, []);
      },
    ),
  ),
);

it.live(
  "fail the call when the change cannot be read",
  onServers(
    Effect.fn(
      /** The answer identifies the change and lacks everything else. */
      function* failChange(servers) {
        yield* inspected(servers);

        servers.api.answer(
          changeRoutes.change,
          success({
            number: 7,
            head: {
              repo: {
                id: 702,
              },
            },
            base: {
              repo: {
                id: 701,
              },
            },
          }),
        );

        yield* refused(inspection(servers), {
          _tag: "RepositoryFailure",
          reason: "InvalidReport",
        });
      },
    ),
  ),
);

it.live(
  "ask every list with 100 items from the first page",
  onServers(
    Effect.fn(
      /** Only the files have a second page. */
      function* askPages(servers) {
        yield* inspected(servers);

        expectEqual(pagesOf(servers, changeRoutes.files), ["1", "2"]);

        for (const route of [
          changeRoutes.files,
          changeRoutes.reviews,
          changeRoutes.threadComments,
          changeRoutes.comments,
          changeRoutes.checks(commits.head),
          changeRoutes.statuses(commits.head),
          changeRoutes.runs,
          changeRoutes.jobs(1),
          changeRoutes.jobs(2),
        ]) {
          expectFields(requestsFor(servers, route).at(0)?.query, {
            per_page: "100",
          });

          expectEqual(pagesOf(servers, route).at(0), "1");
        }
      },
    ),
  ),
);

it.live(
  "follow only the next relation and never its address",
  onServers(
    Effect.fn(
      /** A header without a next page ends the list, and a hostile one changes the number. */
      function* followLinks(servers) {
        /** Announce other relations only. */
        function lastPage() {
          return success([reviewBody(1)], {
            link: `<${servers.storage.origin}/stolen?page=9>; rel="last"`,
          });
        }

        servers.api.answerWith(changeRoutes.reviews, lastPage);

        const single = yield* inspected(servers);

        expectEqual(partOf(single.reviews), whole(1));

        /** Announce a second page at another host. */
        function twoPages({ query }: ServedRequest) {
          return query.page === "2"
            ? success([reviewBody(2)])
            : success([reviewBody(1)], nextLink(servers.storage.origin));
        }

        servers.api.answerWith(changeRoutes.reviews, twoPages);

        const double = yield* inspected(servers);

        expectEqual(partOf(double.reviews), whole(2));

        expectEqual(pagesOf(servers, changeRoutes.reviews), ["1", "1", "2"]);

        expectEqual(requestsFor(servers, changeRoutes.reviews).at(-1)?.query.per_page, "100");

        expectEqual(servers.storage.requests().filter(isStolen), []);
      },
    ),
  ),
);

/** Detect a request for the address of a page link. */
function isStolen({ route }: ServedRequest) {
  return route === "/stolen";
}

it.live(
  "report another count of files as incomplete",
  onServers(
    Effect.fn(
      /** The list holds one file less than the change counts. */
      function* countFiles(servers) {
        const first = yield* inspected(servers);

        servers.update({
          changedFiles: fileCount + 1,
        });

        const second = yield* inspected(servers);

        expectEqual(
          [partOf(first.files), partOf(second.files)],
          [whole(fileCount), ["truncated", "count", fileCount]],
        );
      },
    ),
  ),
);

/** Write one added file whose path follows its position. */
function addedFile(_item: unknown, index: number) {
  return {
    sha: syntheticCommit("9c"),
    filename: `src/file-${index}.ts`,
    status: "added",
    additions: 1,
    deletions: 0,
    changes: 1,
  };
}

/** List the given number of files with distinct paths. */
function manyFiles(length: number) {
  return Array.from(
    {
      length,
    },
    addedFile,
  );
}

it.live(
  "end the files at the limit of the host",
  onServers(
    Effect.fn(
      /**
       * The host lists at most 3,000 files, so a list of that length can be cut off. Each
       * inspection asks the list once, in 30 pages.
       */
      function* limitFiles(servers) {
        serveItems(servers, changeRoutes.files, manyFiles(2999));

        servers.update({
          changedFiles: 2999,
        });

        const below = yield* inspected(servers);

        const askedBefore = timesAsked(servers, changeRoutes.files);

        serveItems(servers, changeRoutes.files, manyFiles(3000));

        servers.update({
          changedFiles: 3000,
        });

        const atLimit = yield* inspected(servers);

        const askedAtLimit = timesAsked(servers, changeRoutes.files) - askedBefore;

        expectEqual(
          [partOf(below.files), partOf(atLimit.files)],
          [whole(2999), ["truncated", "limit", 3000]],
        );

        expectEqual([askedBefore, askedAtLimit], [30, 30]);
      },
    ),
  ),
);

it.live.each<[string, "checks" | "runs" | "jobs", string, string, unknown]>([
  ["checks", "checks", changeRoutes.checks(commits.head), "check_runs", scanBody()],
  ["runs", "runs", changeRoutes.runs, "workflow_runs", runBody()],
  [
    "jobs",
    "jobs",
    changeRoutes.jobs(1),
    "jobs",
    jobBody({
      id: 8101,
      name: "test",
      attempt: 1,
      conclusion: "failure",
    }),
  ],
])(
  "report another count of %s as incomplete",
  /** The same list with the right count is complete. */
  function countList([, part, route, field, item]) {
    return onServers(
      Effect.fn(
        /** Report one item more than the list holds. */
        function* countItems(servers) {
          const first = yield* inspected(servers);

          servers.api.answer(
            route,
            success({
              total_count: 2,
              [field]: [item],
            }),
          );

          const second = yield* inspected(servers);

          expectEqual(first[part].coverage, "complete");

          expectFields(second[part], {
            coverage: "truncated",
            reason: "count",
          });
        },
      ),
    )();
  },
);

it.live(
  "keep a repeated item once and report the list as incomplete",
  onServers(
    Effect.fn(
      /** The same identifier appears twice. */
      function* repeatItem(servers) {
        const first = yield* inspected(servers);

        const comment = commentBody(6301, "Synthetic remark");

        serveItems(servers, changeRoutes.comments, [comment, comment]);

        const second = yield* inspected(servers);

        expectEqual(
          [partOf(first.comments), partOf(second.comments)],
          [whole(2), ["truncated", "count", 1]],
        );
      },
    ),
  ),
);

/** Write a review whose number follows its position. */
function numberedReview(_item: unknown, index: number) {
  return reviewBody(index + 1);
}

/** List the given number of reviews. */
function manyReviews(length: number) {
  return Array.from(
    {
      length,
    },
    numberedReview,
  );
}

it.live(
  "end the reviews after five pages",
  onServers(
    Effect.fn(
      /** 500 reviews fit, and one more exceeds the limit. */
      function* limitReviews(servers) {
        serveItems(servers, changeRoutes.reviews, manyReviews(500));

        const first = yield* inspected(servers);

        serveItems(servers, changeRoutes.reviews, manyReviews(501));

        const second = yield* inspected(servers);

        expectEqual(
          [partOf(first.reviews), partOf(second.reviews)],
          [whole(500), ["truncated", "limit", 500]],
        );

        expectEqual(timesAsked(servers, changeRoutes.reviews), 10);
      },
    ),
  ),
);

/** Serve two pages of reviews, one of which can fail. */
function faultyReviews(origin: string, page: string, fault: Answer): Reply {
  /** Answer the failing page with the fault. */
  return function reply({ query }: ServedRequest) {
    const asked = query.page ?? "1";

    if (asked === page) {
      return fault;
    }

    return asked === "1" ? success([reviewBody(1)], nextLink(origin)) : success([reviewBody(2)]);
  };
}

/** Build a failing answer. */
function failing(status: number): Answer {
  return {
    status,
    headers: {},
    body: {},
  };
}

it.live.each<[string, Answer, string, string | undefined]>([
  ["a refusal", failing(403), "forbidden", "refused"],
  ["another form", success({}), "unavailable", "invalid"],
  ["a fault", failing(500), "unavailable", undefined],
])(
  "record %s as coverage of its part",
  /** Both pages succeed first, then each of them fails. */
  function recordFault([, fault, coverage, reason]) {
    return onServers(
      Effect.fn(
        /** The other parts stay complete. */
        function* failPages(servers) {
          const { origin } = servers.storage;

          servers.api.answerWith(changeRoutes.reviews, faultyReviews(origin, "none", fault));

          const sound = yield* inspected(servers);

          expectEqual(partsOf(sound), sampleParts());

          servers.api.answerWith(changeRoutes.reviews, faultyReviews(origin, "1", fault));

          const first = yield* inspected(servers);

          expectEqual(partsOf(first), {
            ...sampleParts(),
            reviews: [coverage, reason, 0],
          });

          servers.api.answerWith(changeRoutes.reviews, faultyReviews(origin, "2", fault));

          const later = yield* inspected(servers);

          expectEqual(partsOf(later), {
            ...sampleParts(),
            reviews: ["truncated", reason, 1],
          });
        },
      ),
    )();
  },
);

/** Serve two pages of check runs, one of which can fail. */
function faultyChecks(origin: string, page: string, fault: Answer): Reply {
  /** Write one page with the count of both. */
  function pageOf(id: number, headers: Answer["headers"] = {}) {
    return success(
      {
        total_count: 2,
        check_runs: [scanBody("success", id)],
      },
      headers,
    );
  }

  /** Answer the failing page with the fault. */
  return function reply({ query }: ServedRequest) {
    const asked = query.page ?? "1";

    if (asked === page) {
      return fault;
    }

    return asked === "1" ? pageOf(9001, nextLink(origin)) : pageOf(9002);
  };
}

it.live(
  "record a refused list of checks as coverage of its part",
  onServers(
    Effect.fn(
      /** Both pages succeed first, then each of them fails. */
      function* failCheckPages(servers) {
        const { origin } = servers.storage;

        const route = changeRoutes.checks(commits.head);

        servers.api.answerWith(route, faultyChecks(origin, "none", failing(403)));

        const sound = yield* inspected(servers);

        expectEqual(partsOf(sound), {
          ...sampleParts(),
          checks: whole(2),
        });

        servers.api.answerWith(route, faultyChecks(origin, "1", failing(403)));

        const first = yield* inspected(servers);

        expectEqual(partsOf(first), {
          ...sampleParts(),
          checks: ["forbidden", "refused", 0],
        });

        servers.api.answerWith(route, faultyChecks(origin, "2", failing(403)));

        const later = yield* inspected(servers);

        expectEqual(partsOf(later), {
          ...sampleParts(),
          checks: ["truncated", "refused", 1],
        });
      },
    ),
  ),
);

/** Write a check run whose number follows its position. */
function numberedCheck(_item: unknown, index: number) {
  return scanBody("success", index + 1);
}

/** List the given number of check runs. */
function manyChecks(length: number) {
  return Array.from(
    {
      length,
    },
    numberedCheck,
  );
}

it.live(
  "end the checks after ten pages",
  onServers(
    Effect.fn(
      /** 1000 checks fit, and one more exceeds the limit. */
      function* limitChecks(servers) {
        const route = changeRoutes.checks(commits.head);

        serveItems(servers, route, manyChecks(1000), "check_runs");

        const first = yield* inspected(servers);

        serveItems(servers, route, manyChecks(1001), "check_runs");

        const second = yield* inspected(servers);

        expectEqual(
          [partOf(first.checks), partOf(second.checks)],
          [whole(1000), ["truncated", "limit", 1000]],
        );

        // Both inspections read ten pages in each of their two looks.
        expectEqual(timesAsked(servers, route), 40);
      },
    ),
  ),
);

it.live(
  "send nothing after a rate limit",
  onServers(
    Effect.fn(
      /** The first list is limited, so no part is read. */
      function* stopAtLimit(servers) {
        const sound = yield* inspected(servers);

        servers.api.answer(changeRoutes.files, failing(429));

        const limited = yield* inspected(servers);

        expectEqual(partsOf(sound), sampleParts());

        expectEqual(partsOf(limited), emptyParts("unavailable", "rateLimited"));

        expectEqual(servers.api.requests().at(-1)?.route, changeRoutes.files);
      },
    ),
  ),
);

/** Detect the request for the second page of files. */
function isSecondFilePage({ route, query }: ServedRequest) {
  return route === changeRoutes.files && query.page === "2";
}

/** Count the requests that precede the second page of files. */
function callsBeforeSecondPage({ api }: ChangeServers) {
  return api.requests().findIndex(isSecondFilePage);
}

it.live(
  "keep no item when the call limit leaves no confirming read",
  onServers(
    Effect.fn(
      /** The limit allows every request before the second page of files. */
      function* exhaustCalls(servers) {
        const sound = yield* inspected(servers);

        const limited = yield* inspected(servers, limitedRequest(callsBeforeSecondPage(servers)));

        expectEqual(partOf(sound.files), whole(fileCount));

        expectEqual(partOf(limited.files), ["truncated", "limit", 0]);

        expectEqual(partOf(limited.checks), ["truncated", "limit", 0]);
      },
    ),
  ),
);

it.live(
  "report an empty list as complete",
  onServers(
    Effect.fn(
      /** No comment exists. */
      function* readEmptyList(servers) {
        serveItems(servers, changeRoutes.comments, []);

        const record = yield* inspected(servers);

        expectEqual(partOf(record.comments), whole(0));
      },
    ),
  ),
);

it.live(
  "fail the call when access ends within a list",
  onServers(
    Effect.fn(
      /** The grant ends at the second page of the second inspection. */
      function* revokeWithinList(servers) {
        const grant = revocableGrant();

        servers.api.runStepAt(changeRoutes.files, 4, grant.revoke);

        yield* inspected(servers, grant.request);

        yield* refused(inspection(servers, grant.request), {
          _tag: "AccessDenied",
        });
      },
    ),
  ),
);

it.live(
  "fail the call when the transport becomes unsafe within a list",
  onServers(
    Effect.fn(
      /** A proxy appears at the first page of the second inspection. */
      function* addProxy(servers) {
        const environment: Record<string, string> = {};

        const host = {
          ...servers.host(),
          environment,
        };

        /** Set the proxy. */
        function setProxy() {
          environment.HTTPS_PROXY = proxyAddress;
        }

        servers.api.runStepAt(changeRoutes.files, 3, setProxy);

        yield* inspection(servers, changeRequest(), host);

        yield* refused(inspection(servers, changeRequest(), host), {
          reason: "UnsafeTransport",
        });
      },
    ),
  ),
);

/** Reduce a review to its identifier, its commit and whether it is stale. */
function stalenessOf({ citation, stale }: Review) {
  return [citation.id, citation.revision, stale];
}

/** Reduce every review of a record. */
function stalenessIn({ reviews }: ChangeInspection) {
  return reviews?.items.map(stalenessOf);
}

it.live(
  "mark a review of another commit as stale",
  onServers(
    Effect.fn(
      /** The approval of the head becomes stale when the head moves. */
      function* markStale(servers) {
        const first = yield* inspected(servers);

        servers.update({
          head: commits.movedHead,
        });

        const second = yield* inspected(servers);

        expectEqual(stalenessIn(first), [
          ["6101", commits.previousHead, true],
          ["6102", commits.head, false],
        ]);

        expectEqual(stalenessIn(second), [
          ["6101", commits.previousHead, true],
          ["6102", commits.head, true],
        ]);
      },
    ),
  ),
);

/** Reduce a discussion to its comments, its state and its position. */
function threadOf({ comments, resolved, position }: Thread) {
  return {
    comments: comments.map(idOf),
    resolved,
    position,
  };
}

/** Reduce every discussion of a record. */
function threadsIn({ threads }: ChangeInspection) {
  return threads?.items.map(threadOf);
}

/** Describe the position of the sample comments. */
function linePosition() {
  return {
    path: "src/file-3.ts",
    line: 14,
    originalLine: 12,
    originalRevision: commits.previousHead,
    outdated: false,
  };
}

/** Require the three discussions, each with its comments in order. */
function expectJoinedThreads(record: ChangeInspection) {
  expect(threadsIn(record)).toHaveLength(3);

  expect(threadsIn(record)).toEqual(
    expect.arrayContaining([
      {
        comments: ["6201", "6202", "6203"],
        resolved: null,
        position: linePosition(),
      },
      {
        comments: ["6204"],
        resolved: null,
        position: {
          ...linePosition(),
          line: null,
          originalLine: null,
        },
      },
      {
        comments: ["6205", "6206"],
        resolved: null,
        position: linePosition(),
      },
    ]),
  );
}

/** Require the discussion whose present line left the diff. */
function expectOutdatedThread(record: ChangeInspection) {
  expect(threadsIn(record)).toContainEqual({
    comments: ["6203"],
    resolved: null,
    position: {
      path: "src/file-4.ts",
      line: null,
      originalLine: 40,
      originalRevision: commits.previousHead,
      outdated: true,
    },
  });
}

/** Require the same comment with another digest and without its author. */
function expectEdited(first: ChangeInspection, second: ChangeInspection) {
  const before = first.comments?.items.at(0);

  const after = second.comments?.items.at(0);

  expectEqual([before?.author?.id, after?.author], [String(accounts.author.id), null]);

  expectEqual([before?.citation.id, after?.citation.id], ["6301", "6301"]);

  expect(after?.citation.digest).not.toBe(before?.citation.digest);
}

/** Require at least one request for the statuses of a commit. */
function expectStatusesAsked(servers: ChangeServers, sha: string) {
  expect(timesAsked(servers, changeRoutes.statuses(sha))).toBeGreaterThan(0);
}

/** Require a check without an attempt. */
function expectNoAttempt(check: unknown) {
  expect(check).not.toHaveProperty("attempt");
}

it.live(
  "join replies from oldest to newest and keep orphaned replies together",
  onServers(
    Effect.fn(
      /** A comment on a whole file is not outdated. */
      function* joinReplies(servers) {
        serveItems(servers, changeRoutes.threadComments, [
          threadBody(6201, 11),
          fileThreadBody(),
          threadBody(6205, 24, 999),
          threadBody(6203, 22, 6201),
          threadBody(6202, 21, 6201),
          threadBody(6206, 25, 999),
        ]);

        const record = yield* inspected(servers);

        expectJoinedThreads(record);
      },
    ),
  ),
);

it.live(
  "keep the original place of an outdated discussion",
  onServers(
    Effect.fn(
      /** The present line of the second discussion left the diff. */
      function* readOutdated(servers) {
        const record = yield* inspected(servers);

        expectOutdatedThread(record);
      },
    ),
  ),
);

it.live(
  "report a deleted author as null and an edit as another digest",
  onServers(
    Effect.fn(
      /** The identifier of the citation stays. */
      function* editComment(servers) {
        serveItems(servers, changeRoutes.comments, [commentBody(6301, "Before")]);

        const first = yield* inspected(servers);

        serveItems(servers, changeRoutes.comments, [commentBody(6301, "After", null)]);

        const second = yield* inspected(servers);

        expectEdited(first, second);
      },
    ),
  ),
);

/** Require that the record keeps each text and holds no marker of a credential. */
function expectRedactedBodies(record: ChangeInspection, bodies: readonly string[]) {
  const written = JSON.stringify(record);

  for (const body of bodies) {
    expect(written).toContain(JSON.stringify(body));
  }

  for (const marker of [tokenMarker, logSecretMarker]) {
    expect(written).not.toContain(marker);
  }
}

it.live(
  "remove known credentials from the texts of the discussion",
  onServers(
    Effect.fn(
      /** The text around each credential stays. */
      function* redactDiscussion(servers) {
        serveItems(servers, changeRoutes.reviews, [
          {
            ...reviewBody(6101),
            body: `Run with API_TOKEN=${logSecretMarker} first`,
          },
        ]);

        serveItems(servers, changeRoutes.threadComments, [
          {
            ...threadBody(6201, 10),
            body: `Rotate token=${tokenMarker} today`,
          },
          {
            ...threadBody(6202, 11, 6201),
            body: `Used --passwd ${logSecretMarker} here`,
          },
        ]);

        serveItems(servers, changeRoutes.comments, [
          commentBody(6301, `Set password: ${tokenMarker} again`),
        ]);

        const record = yield* inspected(servers);

        expectRedactedBodies(record, [
          "Run with API_TOKEN=[redacted] first",
          "Rotate token=[redacted] today",
          "Used --passwd [redacted] here",
          "Set password: [redacted] again",
        ]);
      },
    ),
  ),
);

/** Find one comment of the general conversation. */
function commentOf({ comments }: ChangeInspection, id: string) {
  /** Compare the identifier. */
  function isWanted({ citation }: Cited) {
    return citation.id === id;
  }

  return comments?.items.find(isWanted);
}

/** Require one redacted text for two originals, which keep different digests. */
function expectSameTextOtherDigest(first: ChangeInspection, second: ChangeInspection) {
  const before = commentOf(first, "6301");

  const after = commentOf(second, "6301");

  expect([before?.body, after?.body]).toEqual([
    "Keep\nAPI_TOKEN=[redacted]\nclean",
    "Keep\nAPI_TOKEN=[redacted]\nclean",
  ]);

  expect(before?.citation.digest).not.toBe(after?.citation.digest);
}

it.live(
  "cite the original text of a comment that lost a credential",
  onServers(
    Effect.fn(
      /** A text without a credential stays the same, with its line breaks. */
      function* citeOriginal(servers) {
        const untouched = commentBody(6302, "First line\nSecond line");

        serveItems(servers, changeRoutes.comments, [
          commentBody(6301, `Keep\nAPI_TOKEN=${logSecretMarker}-a\nclean`),
          untouched,
        ]);

        const first = yield* inspected(servers);

        serveItems(servers, changeRoutes.comments, [
          commentBody(6301, `Keep\nAPI_TOKEN=${logSecretMarker}-b\nclean`),
          untouched,
        ]);

        const second = yield* inspected(servers);

        expectSameTextOtherDigest(first, second);

        expectFields(commentOf(first, "6302"), {
          body: "First line\nSecond line",
        });
      },
    ),
  ),
);

it.live(
  "read checks, statuses and runs of the head and the merge",
  onServers(
    Effect.fn(
      /** Without a prepared merge only the head is asked. */
      function* readCommits(servers) {
        serveItems(servers, changeRoutes.checks(commits.merge), [mergeScanBody()], "check_runs");

        const record = yield* inspected(servers);

        expectEqual(record.checks.items.length, 6);

        for (const sha of [commits.head, commits.merge]) {
          expectFields(requestsFor(servers, changeRoutes.checks(sha)).at(0)?.query, {
            filter: "all",
          });

          expectStatusesAsked(servers, sha);
        }

        expectEqual(runCommitsAsked(servers).slice(0, 2), [commits.head, commits.merge]);

        const runsBefore = timesAsked(servers, changeRoutes.runs);

        const before = timesAsked(servers, changeRoutes.checks(commits.merge));

        servers.update({
          merge: null,
        });

        yield* inspected(servers);

        expectEqual(timesAsked(servers, changeRoutes.checks(commits.merge)), before);

        expectEqual(new Set(runCommitsAsked(servers).slice(runsBefore)), new Set([commits.head]));
      },
    ),
  ),
);

/** Name the route of the jobs of any run. */
function attemptRoute(runId: number, attempt: number) {
  return `${changeRoutes.repository}/actions/runs/${runId}/attempts/${attempt}/jobs`;
}

/** Serve the given runs, all with one number of attempts that have no job. */
function serveAttempts(servers: ChangeServers, runIds: readonly number[], attempts: number) {
  const runs: unknown[] = [];

  for (const runId of runIds) {
    runs.push(runBody(runId, attempts));

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      serveItems(servers, attemptRoute(runId, attempt), [], "jobs");
    }
  }

  serveRuns(servers, runs);
}

/** Detect a request for the jobs of an attempt. */
function asksJobs({ route }: ServedRequest) {
  return route.endsWith("/jobs");
}

/** Count the requests for jobs. */
function jobRequests({ api }: ChangeServers) {
  return api.requests().filter(asksJobs).length;
}

it.live(
  "ask only the newest ten attempts of a run",
  onServers(
    Effect.fn(
      /** Ten attempts fit, and the eleventh drops the first one. */
      function* limitAttempts(servers) {
        serveAttempts(servers, [workflow.runId], 10);

        const first = yield* inspected(servers);

        expectEqual([first.jobs.coverage, jobRequests(servers)], ["complete", 10]);

        serveAttempts(servers, [workflow.runId], 11);

        const second = yield* inspected(servers);

        expectFields(second.jobs, {
          coverage: "truncated",
          reason: "limit",
        });

        expectEqual(jobRequests(servers), 20);

        expectEqual(timesAsked(servers, attemptRoute(workflow.runId, 1)), 1);
      },
    ),
  ),
);

it.live(
  "ask at most fifty attempts together",
  onServers(
    Effect.fn(
      /** Six runs of ten attempts exceed the limit. */
      function* limitAllAttempts(servers) {
        serveAttempts(servers, [8001, 8002, 8003, 8004, 8005, 8006], 10);

        const record = yield* inspected(servers);

        expectFields(record.jobs, {
          coverage: "truncated",
          reason: "limit",
        });

        expectEqual(jobRequests(servers), 50);
      },
    ),
  ),
);

/** Reduce a check to its identifier, attempt and conclusion. */
function attemptOf({ citation, attempt, conclusion }: Check) {
  return [citation.id, attempt, conclusion];
}

/** Reduce a job to its identifier, attempt and conclusion. */
function jobAttemptOf({ citation, attempt, conclusion }: Job) {
  return [citation.id, attempt, conclusion];
}

/** Require the failed attempt beside its successful retry. */
function expectBothAttempts({ checks, jobs }: ChangeInspection) {
  const retried = [
    ["8101", 1, "failure"],
    ["8201", 2, "success"],
  ];

  expect(checks.items.map(attemptOf)).toEqual(expect.arrayContaining(retried));

  expect(jobs.items.map(jobAttemptOf)).toEqual(expect.arrayContaining(retried));
}

/** Find one check of a record. */
function checkOf({ checks }: ChangeInspection, id: string) {
  /** Compare the identifier. */
  function isWanted(check: Check) {
    return check.citation.id === id;
  }

  return checks.items.find(isWanted);
}

/** Require that a check names no workflow run. */
function expectNoRun(check: unknown) {
  for (const field of ["runId", "attempt", "workflowPath", "event", "testedListedCommit"]) {
    expect(check).not.toHaveProperty(field);
  }
}

it.live(
  "keep both attempts and join checks to their run and job",
  onServers(
    Effect.fn(
      /** A check without its job has no attempt, and another app has no run. */
      function* joinChecks(servers) {
        const first = yield* inspected(servers);

        expectBothAttempts(first);

        expectFields(checkOf(first, "8101"), {
          runId: "8001",
          workflowPath: workflow.path,
          event: workflow.event,
          testedListedCommit: false,
          attempt: 1,
        });

        expectNoRun(checkOf(first, "9001"));

        serveItems(servers, changeRoutes.jobs(1), [], "jobs");

        const second = yield* inspected(servers);

        expectFields(checkOf(second, "8101"), {
          runId: "8001",
        });

        expectNoAttempt(checkOf(second, "8101"));
      },
    ),
  ),
);

it.live(
  "expect a run for a check of the Actions app alone",
  onServers(
    Effect.fn(
      /** The scan comes from another app. */
      function* markExpectedRun(servers) {
        const record = yield* inspected(servers);

        expectFields(checkOf(record, "8201"), {
          expectsRun: true,
        });

        expectFields(checkOf(record, "9001"), {
          expectsRun: false,
        });
      },
    ),
  ),
);

/** Write the check of a run that the host started for the prepared merge. */
function mergeTestBody() {
  return {
    ...checkBody({
      id: 8901,
      name: "test",
      app: apps.actions,
      conclusion: "success",
      sha: commits.merge,
    }),
    check_suite: {
      id: 8600,
    },
  };
}

/** Write the push run of the prepared merge, which has no job here. */
function mergeRunBody() {
  return {
    ...runBody(8009, 1, "push"),
    head_sha: commits.merge,
    check_suite_id: 8600,
  };
}

/** Require one check of the workflow app for the merge, by its name alone. */
const namedMergePolicy: GatePolicy = {
  candidate: {
    kind: "merge",
  },
  checks: [
    {
      kind: "check",
      appId: String(apps.actions.id),
      name: "test",
    },
  ],
};

/** Require the scan of the merge alone. */
const mergeScanPolicy: GatePolicy = {
  candidate: {
    kind: "merge",
  },
  checks: [
    {
      kind: "check",
      appId: String(apps.scanner.id),
      name: "scan",
    },
  ],
};

/** Require a judgement of the merge with one finding for the given reason. */
function expectMergeRefusal(record: ChangeInspection, code: string) {
  expect(judgeChange(record, namedMergePolicy)).toMatchObject({
    status: "inconclusive",
    sha: commits.merge,
    reasons: [
      {
        code,
      },
    ],
  });
}

it.live(
  "join a check of the merge to the run that the host lists under the merge",
  onServers(
    Effect.fn(
      /** The requirement declares no workflow, so a check of a run does not count. */
      function* joinMergeRun(servers) {
        serveItems(servers, changeRoutes.checks(commits.merge), [mergeTestBody()], "check_runs");

        serveRuns(servers, [runBody()], [mergeRunBody()]);

        serveItems(servers, attemptRoute(8009, 1), [], "jobs");

        const record = yield* inspected(servers);

        expectFields(checkOf(record, "8901"), {
          runId: "8009",
          workflowPath: workflow.path,
          event: "push",
          testedListedCommit: true,
        });

        expectMergeRefusal(record, "wrongWorkflow");
      },
    ),
  ),
);

it.live(
  "judge no check of the merge whose run is not listed yet",
  onServers(
    Effect.fn(
      /** A check of an app without runs passes for the same merge. */
      function* awaitMergeRun(servers) {
        serveItems(
          servers,
          changeRoutes.checks(commits.merge),
          [mergeTestBody(), mergeScanBody()],
          "check_runs",
        );

        serveRuns(servers, [runBody()]);

        const record = yield* inspected(servers);

        expectNoRun(checkOf(record, "8901"));

        expectFields(judgeChange(record, mergeScanPolicy), {
          status: "passed",
          sha: commits.merge,
        });

        expectMergeRefusal(record, "incompleteCoverage");
      },
    ),
  ),
);

it.live.each<[string, boolean]>([
  ["push", true],
  ["merge_group", true],
  ["workflow_dispatch", true],
  ["schedule", true],
  ["pull_request", false],
  ["pull_request_target", false],
  ["workflow_run", false],
])(
  "judge the tested commit of the event %s",
  /** Only some events are known to test the listed commit. */
  function judgeEvent([event, tested]) {
    return onServers(
      Effect.fn(
        /** Serve the run with this event. */
        function* readEvent(servers) {
          serveRuns(servers, [runBody(workflow.runId, 2, event)]);

          const record = yield* inspected(servers);

          expectFields(checkOf(record, "8201"), {
            event,
            testedListedCommit: tested,
          });
        },
      ),
    )();
  },
);

it.live.each<[string, string | null, string, string | null]>([
  ["completed", "success", "completed", "success"],
  ["completed", "failure", "completed", "failure"],
  ["completed", "neutral", "completed", "neutral"],
  ["completed", "cancelled", "completed", "cancelled"],
  ["completed", "skipped", "completed", "skipped"],
  ["completed", "timed_out", "completed", "timedOut"],
  ["completed", "action_required", "completed", "actionRequired"],
  ["completed", "startup_failure", "completed", "other"],
  ["completed", "stale", "completed", "other"],
  ["completed", "synthetic_unknown", "completed", "other"],
  ["in_progress", null, "running", null],
  ["queued", null, "queued", null],
  ["waiting", null, "queued", null],
  ["pending", null, "queued", null],
])(
  "translate a check that is %s with %s",
  /** The progress and the conclusion use the shared names. */
  function translateCheck([status, conclusion, progress, result]) {
    return onServers(
      Effect.fn(
        /** Serve one check in this state. */
        function* readState(servers) {
          serveItems(
            servers,
            changeRoutes.checks(commits.head),
            [
              {
                ...scanBody(conclusion),
                status,
              },
            ],
            "check_runs",
          );

          const record = yield* inspected(servers);

          expectFields(record.checks.items, [
            {
              status: progress,
              conclusion: result,
            },
          ]);
        },
      ),
    )();
  },
);

it.live.each<[string, string | null, string, string | null]>([
  ["completed", "timed_out", "completed", "timedOut"],
  ["in_progress", null, "running", null],
])(
  "translate a run that is %s with %s",
  /** A run uses the shared names. */
  function translateRun([status, conclusion, progress, result]) {
    return onServers(
      Effect.fn(
        /** Serve one run in this state. */
        function* readRunState(servers) {
          serveRuns(servers, [
            {
              ...runBody(),
              status,
              conclusion,
            },
          ]);

          const record = yield* inspected(servers);

          expectFields(record.runs.items, [
            {
              status: progress,
              conclusion: result,
            },
          ]);
        },
      ),
    )();
  },
);

it.live.each<[string, string | null, string, string | null]>([
  ["completed", "timed_out", "completed", "timedOut"],
  ["in_progress", null, "running", null],
])(
  "translate a job that is %s with %s",
  /** A job uses the shared names. */
  function translateJob([status, conclusion, progress, result]) {
    return onServers(
      Effect.fn(
        /** Serve one job in this state. */
        function* readJobState(servers) {
          const job = jobBody({
            id: 8101,
            name: "test",
            attempt: 1,
            conclusion,
          });

          serveItems(
            servers,
            changeRoutes.jobs(1),
            [
              {
                ...job,
                status,
              },
            ],
            "jobs",
          );

          serveItems(servers, changeRoutes.jobs(2), [], "jobs");

          const record = yield* inspected(servers);

          expectFields(record.jobs.items, [
            {
              status: progress,
              conclusion: result,
            },
          ]);
        },
      ),
    )();
  },
);

/** Require a pass for the declared apps only. */
function expectGate(record: ChangeInspection) {
  expectFields(judgeChange(record, requiredPolicy), {
    status: "passed",
    sha: commits.head,
    caveats: ["testedCommitUnknown", "producerUnproven"],
  });

  expectFields(
    judgeChange(record, {
      ...requiredPolicy,
      checks: [
        {
          kind: "check",
          appId: "1",
          name: "scan",
        },
      ],
    }),
    {
      status: "inconclusive",
    },
  );
}

it.live(
  "pass the gate with the sample for its declared producers",
  onServers(
    Effect.fn(
      /** Another app ID does not pass. */
      function* judgeSample(servers) {
        const record = yield* inspected(servers);

        expectGate(record);
      },
    ),
  ),
);

it.live(
  "discard every part when the head moves",
  onServers(
    Effect.fn(
      /** The candidate keeps the first head alone. */
      function* moveHead(servers) {
        /** Push another commit. */
        function push() {
          servers.update({
            head: commits.movedHead,
          });
        }

        servers.api.runStepAt(changeRoutes.jobs(2), 1, push);

        const record = yield* inspected(servers);

        expectEqual(record.candidate, {
          ...sampleCandidate(),
          targetTip: null,
          comparisonBase: null,
          mergeSha: null,
        });

        expectEqual(partsOf(record), emptyParts("unavailable", "changed"));

        expectEqual(timesAsked(servers, changeRoutes.reviews), 1);
      },
    ),
  ),
);

it.live(
  "discard the comparison and the files when the target tip moves",
  onServers(
    Effect.fn(
      /** The other parts belong to the head and stay. */
      function* moveTip(servers) {
        /** Advance the target branch. */
        function advance() {
          servers.update({
            targetTip: commits.movedTip,
          });
        }

        servers.api.runStepAt(changeRoutes.jobs(2), 1, advance);

        const record = yield* inspected(servers);

        expectEqual(record.candidate, {
          ...sampleCandidate(),
          targetTip: null,
          comparisonBase: null,
          mergeSha: null,
        });

        expectEqual(partsOf(record), {
          ...sampleParts(),
          files: ["unavailable", "changed", 0],
        });
      },
    ),
  ),
);

it.live(
  "discard the comparison and the files when the change names another target commit",
  onServers(
    Effect.fn(
      /** The tip stays. A later inspection, during which the name stays too, keeps both. */
      function* renameTarget(servers) {
        /** Name the present tip as the target commit of the change. */
        function rename() {
          servers.update({
            listedTarget: commits.targetTip,
          });
        }

        servers.api.runStepAt(changeRoutes.jobs(2), 1, rename);

        const record = yield* inspected(servers);

        expectEqual(record.candidate, {
          ...sampleCandidate(),
          targetTip: null,
          comparisonBase: null,
          mergeSha: null,
        });

        expectEqual(partsOf(record), {
          ...sampleParts(),
          files: ["unavailable", "changed", 0],
        });

        const settled = yield* inspected(servers);

        expectEqual(settled.candidate, {
          ...sampleCandidate(),
          comparisonBase: commits.targetTip,
        });

        expectEqual(partsOf(settled), sampleParts());
      },
    ),
  ),
);

it.live(
  "discard only the merge when another merge replaces it",
  onServers(
    Effect.fn(
      /** Every part stays. */
      function* moveMerge(servers) {
        /** Withdraw the prepared merge. */
        function withdraw() {
          servers.update({
            merge: null,
          });
        }

        servers.api.runStepAt(changeRoutes.jobs(2), 1, withdraw);

        const record = yield* inspected(servers);

        expectEqual(record.candidate, {
          ...sampleCandidate(),
          mergeSha: null,
        });

        expectEqual(partsOf(record), sampleParts());
      },
    ),
  ),
);

/** Describe the sample after the checks of the head moved. */
function movedCheckParts() {
  const discarded = ["unavailable", "changed", 0];

  return {
    ...sampleParts(),
    checks: discarded,
    runs: discarded,
    jobs: discarded,
  };
}

it.live(
  "discard checks, runs and jobs when a new attempt starts",
  onServers(
    Effect.fn(
      /** The statuses stay, and nothing is read a third time. */
      function* retryRun(servers) {
        /** Start the third attempt. */
        function retry() {
          servers.update({
            runAttempt: 3,
          });
        }

        servers.api.runStepAt(changeRoutes.jobs(2), 1, retry);

        const record = yield* inspected(servers);

        expectEqual(partsOf(record), movedCheckParts());

        expectEqual(timesAsked(servers, changeRoutes.runs), 4);

        expectEqual(timesAsked(servers, changeRoutes.checks(commits.head)), 2);

        expectEqual(timesAsked(servers, changeRoutes.statuses(commits.head)), 2);

        expectEqual(timesAsked(servers, changeRoutes.branch), 4);

        expectEqual(timesAsked(servers, changeRoutes.jobs(1)), 1);
      },
    ),
  ),
);

it.live.each<[string, unknown[]]>([
  ["a new check", [scanBody(), scanBody("success", 9002)]],
  ["another conclusion", [scanBody("failure")]],
])(
  "discard checks, runs and jobs after %s",
  /** The statuses stay. */
  function moveChecks([, later]) {
    return onServers(
      Effect.fn(
        /** Replace the check runs during the collection. */
        function* replaceChecks(servers) {
          const route = changeRoutes.checks(commits.head);

          serveItems(servers, route, [scanBody()], "check_runs");

          /** Serve the later check runs. */
          function replace() {
            serveItems(servers, route, later, "check_runs");
          }

          servers.api.runStepAt(changeRoutes.jobs(2), 1, replace);

          const record = yield* inspected(servers);

          expectEqual(partsOf(record), movedCheckParts());
        },
      ),
    )();
  },
);

/** Require the scan of the head alone. */
const headScanPolicy: GatePolicy = {
  candidate: {
    kind: "head",
  },
  checks: [
    {
      kind: "check",
      appId: String(apps.scanner.id),
      name: "scan",
    },
  ],
};

it.live(
  "discard checks, runs and jobs when the second read of the checks is miscounted",
  onServers(
    Effect.fn(
      /** The items stay the same, and only the count of the host differs. */
      function* miscountChecks(servers) {
        const route = changeRoutes.checks(commits.head);

        serveItems(servers, route, [scanBody()], "check_runs");

        /** Report one check more than the list holds. */
        function miscount() {
          servers.api.answer(
            route,
            success({
              total_count: 2,
              check_runs: [scanBody()],
            }),
          );
        }

        // The checks were read once by now, so only the second read is miscounted.
        servers.api.runStepAt(changeRoutes.jobs(2), 1, miscount);

        const record = yield* inspected(servers);

        expectEqual(partsOf(record), movedCheckParts());

        expectFields(judgeChange(record, headScanPolicy), {
          status: "inconclusive",
          reasons: [
            {
              code: "incompleteCoverage",
              check: headScanPolicy.checks[0],
            },
          ],
        });
      },
    ),
  ),
);

it.live(
  "discard the statuses alone after a new status",
  onServers(
    Effect.fn(
      /** Checks, runs and jobs stay. */
      function* addStatus(servers) {
        /** Add a failed status. */
        function append() {
          serveItems(servers, changeRoutes.statuses(commits.head), [statusBody(6403, "failure")]);
        }

        servers.api.runStepAt(changeRoutes.jobs(2), 1, append);

        const record = yield* inspected(servers);

        expectEqual(partsOf(record), {
          ...sampleParts(),
          statuses: ["unavailable", "changed", 0],
        });
      },
    ),
  ),
);

/** Name the account with which the workflows of every repository write statuses. */
const actionsAccount = {
  id: 41898282,
  login: "github-actions[bot]",
};

/** Read the mark of one status, and tell a missing key apart from an empty value. */
function sharedMarkOf(record: ChangeInspection, id: string) {
  /** Select the status by its citation. */
  function hasId({ citation }: CommitStatus) {
    return citation.id === id;
  }

  const status = record.statuses?.items.find(hasId);

  if (status === undefined) {
    return "no status";
  }

  return Object.hasOwn(status, "sharedCreator") ? status.sharedCreator : "no key";
}

it.live(
  "mark only the status that the shared account of GitHub Actions wrote",
  onServers(
    Effect.fn(
      /** Both statuses of the head exist from the start, each in a context of its own. */
      function* markSharedCreator(servers) {
        serveItems(servers, changeRoutes.statuses(commits.head), [
          statusBody(6401, "success", actionsAccount),
          {
            ...statusBody(6402, "success"),
            context: "lint",
          },
        ]);

        const record = yield* inspected(servers);

        expectEqual([sharedMarkOf(record, "6401"), sharedMarkOf(record, "6402")], [true, "no key"]);
      },
    ),
  ),
);

it.live.each<[string, object | null, string | null]>([
  [
    "the shared identifier with another login",
    {
      ...actionsAccount,
      login: accounts.automation.login,
    },
    String(actionsAccount.id),
  ],
  [
    "an account without a login",
    {
      id: actionsAccount.id,
    },
    String(actionsAccount.id),
  ],
  ["a deleted account", null, null],
])(
  "leave the status of %s unmarked",
  /** The status is read completely, so only the mark is missing. */
  function keepUnmarked([, creator, creatorId]) {
    return onServers(
      Effect.fn(
        /** Serve one status of this creator. */
        function* inspectUnmarked(servers) {
          serveItems(servers, changeRoutes.statuses(commits.head), [
            statusBody(6401, "success", creator),
          ]);

          const record = yield* inspected(servers);

          expectEqual(partOf(record.statuses), whole(1));

          expectFields(record.statuses?.items.at(0), {
            creatorId,
          });

          expectEqual(sharedMarkOf(record, "6401"), "no key");
        },
      ),
    )();
  },
);

/** Inspect a head whose only status has this state and creator, and return its digest. */
function statusDigest(servers: ChangeServers, state: string, creator: object) {
  /** Take the digest of the only status. */
  function digestOf(record: ChangeInspection) {
    expectEqual(partOf(record.statuses), whole(1));

    return record.statuses?.items.at(0)?.citation.digest;
  }

  serveItems(servers, changeRoutes.statuses(commits.head), [statusBody(6401, state, creator)]);

  return Effect.map(inspected(servers), digestOf);
}

it.live(
  "keep the digest of a status when only the login of its creator differs",
  onServers(
    Effect.fn(
      /** Another state under the same login is the control. */
      function* compareStatusDigests(servers) {
        const renamedAccount = {
          ...actionsAccount,
          login: accounts.automation.login,
        };

        const shared = yield* statusDigest(servers, "success", actionsAccount);

        const renamed = yield* statusDigest(servers, "success", renamedAccount);

        const failed = yield* statusDigest(servers, "failure", renamedAccount);

        expectEqual(renamed, shared);

        expect(failed).not.toBe(renamed);
      },
    ),
  ),
);

it.live(
  "doubt the discussions after another change of them",
  onServers(
    Effect.fn(
      /** The items stay. */
      function* touchDiscussion(servers) {
        /** Record a later change of the discussion. */
        function touch() {
          servers.update({
            updatedAt: moment(41),
          });
        }

        servers.api.runStepAt(changeRoutes.reviews, 1, touch);

        const record = yield* inspected(servers);

        expectEqual(partsOf(record), {
          ...sampleParts(),
          reviews: ["truncated", "changed", 2],
          threads: ["truncated", "changed", 2],
          comments: ["truncated", "changed", 2],
        });
      },
    ),
  ),
);

it.live.each<[string, number, string, string]>([
  ["refused", 403, "forbidden", "refused"],
  ["limited", 429, "unavailable", "rateLimited"],
])(
  "keep no item when the second look is %s",
  /** Nothing proves that the path still leads to the verified repository. */
  function failSecondLook([, status, coverage, reason]) {
    return onServers(
      Effect.fn(
        /** Fail the change after the last lists. */
        function* failLook(servers) {
          /** Refuse every later read of the change. */
          function fail() {
            servers.api.answer(changeRoutes.change, failing(status));
          }

          servers.api.runStepAt(changeRoutes.jobs(2), 1, fail);

          const record = yield* inspected(servers);

          expectEqual(partsOf(record), unprovenParts(coverage, reason));

          expectFields(judgeChange(record, requiredPolicy), {
            status: "inconclusive",
          });
        },
      ),
    )();
  },
);

/** Require doubtful files beside complete checks and runs, and a gate that does not pass. */
function expectDoubtedFiles(record: ChangeInspection) {
  expect(partOf(record.files)).toEqual(["truncated", "changed", fileCount]);

  expect([partOf(record.checks), partOf(record.runs)]).toEqual([whole(5), whole(1)]);

  expect(judgeChange(record, requiredPolicy)).toMatchObject({
    status: "inconclusive",
  });
}

it.live(
  "doubt the files after a change of the change during their list",
  onServers(
    Effect.fn(
      /** The head is the same again, and only the later time remains. */
      function* returnHead(servers) {
        /** Record a later change of the change. */
        function touch() {
          servers.update({
            updatedAt: moment(41),
          });
        }

        servers.api.runStepAt(changeRoutes.files, 3, touch);

        const sound = yield* inspected(servers);

        const record = yield* inspected(servers);

        expectEqual(partsOf(sound), sampleParts());

        expectDoubtedFiles(record);
      },
    ),
  ),
);

it.live(
  "doubt the files when the head moves away during their list and returns",
  onServers(
    Effect.fn(
      /** The last read sees the first head again. */
      function* moveAndReturn(servers) {
        /** Push another commit. */
        function push() {
          servers.update({
            head: commits.movedHead,
          });
        }

        /** Return to the first head at a later time. */
        function revert() {
          servers.update({
            head: commits.head,
            updatedAt: moment(41),
          });
        }

        servers.api.runStepAt(changeRoutes.files, 3, push);

        // The first request for checks of the second inspection, before its second look.
        servers.api.runStepAt(changeRoutes.checks(commits.head), 3, revert);

        const sound = yield* inspected(servers);

        const record = yield* inspected(servers);

        expectEqual(partsOf(sound), sampleParts());

        expectEqual(record.candidate.head, commits.head);

        expectDoubtedFiles(record);
      },
    ),
  ),
);

it.live(
  "doubt the files alone when the read after them is refused",
  onServers(
    Effect.fn(
      /** The last read of the change succeeds again. */
      function* refuseReadAfterFiles(servers) {
        /** Refuse the next reads of the change. */
        function refuse() {
          servers.api.answer(changeRoutes.change, failing(403));
        }

        /** Answer with the unchanged change again. */
        function restore() {
          servers.api.answer(changeRoutes.change, success(unchangedChangeBody()));
        }

        servers.api.runStepAt(changeRoutes.files, 4, refuse);

        servers.api.runStepAt(changeRoutes.checks(commits.head), 3, restore);

        const sound = yield* inspected(servers);

        const record = yield* inspected(servers);

        expectEqual(partsOf(sound), sampleParts());

        expectEqual(partsOf(record), {
          ...sampleParts(),
          files: ["truncated", "refused", fileCount],
        });
      },
    ),
  ),
);

it.live(
  "read the change again only after a complete list of files",
  onServers(
    Effect.fn(
      /** A refused list saves one read of the change. */
      function* skipRead(servers) {
        yield* inspected(servers);

        const complete = timesAsked(servers, changeRoutes.change);

        servers.api.answer(changeRoutes.files, failing(403));

        yield* inspected(servers);

        const incomplete = timesAsked(servers, changeRoutes.change) - complete;

        expectEqual(incomplete, complete - 1);
      },
    ),
  ),
);

it.live(
  "discard the comparison and the files when the target branch changes",
  onServers(
    Effect.fn(
      /** The other branch has the same tip. The candidate names no branch. */
      function* retarget(servers) {
        /** Move the change to the other branch. */
        function move() {
          servers.update({
            targetBranch: otherBranch,
          });
        }

        servers.api.runStepAt(changeRoutes.jobs(2), 2, move);

        const sound = yield* inspected(servers);

        const record = yield* inspected(servers);

        expectEqual(sound.candidate, sampleCandidate());

        expectEqual(record.candidate, {
          ...sampleCandidate(),
          targetBranch: null,
          targetTip: null,
          comparisonBase: null,
          mergeSha: null,
        });

        expectEqual(partsOf(record), {
          ...sampleParts(),
          files: ["unavailable", "changed", 0],
        });
      },
    ),
  ),
);

it.live(
  "send nothing but GET for a change and a revision",
  onServers(
    Effect.fn(
      /** Both servers count no other method. */
      function* readOnly(servers) {
        yield* inspected(servers);

        yield* inspected(servers, revisionRequest(commits.head));

        expectEqual([servers.api.mutations(), servers.storage.mutations()], [0, 0]);
      },
    ),
  ),
);

/** Write the content of one workflow file at one commit, as the record names it. */
function workflowEntry(
  commit: string,
  blob: string | null = workflowBlobs.present,
  path = workflow.path,
) {
  return {
    path,
    commit,
    blob,
  };
}

/** Order two workflow entries by their file and then by their commit. */
function compareEntries(left: WorkflowFile, right: WorkflowFile) {
  return `${left.path} ${left.commit}`.localeCompare(`${right.path} ${right.commit}`);
}

/** List the workflow entries of a record in a stable order. */
function entriesOf({ workflows }: ChangeInspection) {
  return workflows?.items.toSorted(compareEntries);
}

/** Name one file at the head, the target tip and the merge, in the stable order. */
function entriesWith(tip: string | null = workflowBlobs.present, path = workflow.path) {
  return [
    workflowEntry(commits.head, workflowBlobs.present, path),
    workflowEntry(commits.targetTip, tip, path),
    workflowEntry(commits.merge, workflowBlobs.present, path),
  ];
}

/** Describe the origin of the unchanged sample. */
function sampleOrigin() {
  return {
    change: sampleNumber,
    headBranch: sourceBranch.ref,
    openedAt: Date.parse(moment(10)),
    retargetedAt: null,
    otherChanges: [],
  };
}

/** Require a pass whose workflow file and run origin are both proven. */
function expectProvenPass(record: ChangeInspection) {
  expectFields(judgeChange(record, requiredPolicy), {
    status: "passed",
    sha: commits.head,
    caveats: ["testedCommitUnknown", "producerUnproven"],
  });
}

/** Require a judgement that does not pass for this one reason. */
function expectDoubt(record: ChangeInspection, code: string) {
  expectFields(judgeChange(record, requiredPolicy), {
    status: "inconclusive",
    reasons: [
      {
        code,
      },
    ],
  });
}

/** List the commits whose workflow files were asked, in a stable order. */
function workflowCommitsAsked(servers: ChangeServers) {
  /** Read the asked commit. */
  function commitOf({ query }: ServedRequest) {
    return query.ref;
  }

  return requestsFor(servers, changeRoutes.workflowFiles).map(commitOf).toSorted();
}

it.live(
  "record the workflow files, the origin and the compared time of a change",
  onServers(
    Effect.fn(
      /** The gate then passes without an unverified workflow. */
      function* proveSample(servers) {
        const times = {
          jobs: Infinity,
          reviews: -Infinity,
        };

        /** Note a request of the first look. */
        function noteJobs() {
          times.jobs = Date.now();
        }

        /** Note the first request of the discussions. */
        function noteReviews() {
          times.reviews = Date.now();
        }

        servers.api.runStepAt(changeRoutes.jobs(1), 1, noteJobs);

        servers.api.runStepAt(changeRoutes.reviews, 1, noteReviews);

        const started = yield* Clock.currentTimeMillis;

        const record = yield* inspected(servers);

        expectDecodable(record);

        expectEqual(partOf(record.workflows), whole(3));

        expectEqual(entriesOf(record), entriesWith());

        expectEqual(record.origin, sampleOrigin());

        expectFields(record.runs.items, [
          {
            createdAt: Date.parse(moment(14)),
            headBranch: sourceBranch.ref,
            headRepositoryId: changeIdentities.forkId,
          },
        ]);

        expect(record.comparedAt).toBeGreaterThanOrEqual(Math.max(started, times.jobs));

        expect(record.comparedAt).toBeLessThanOrEqual(Math.min(record.observedAt, times.reviews));

        expectProvenPass(record);

        expectEqual(
          workflowCommitsAsked(servers),
          [commits.head, commits.targetTip, commits.merge].toSorted(),
        );

        expectFields(requestsFor(servers, changeRoutes.events).at(0)?.query, {
          per_page: "100",
        });

        expectFields(requestsFor(servers, changeRoutes.changes).at(0)?.query, {
          head: sourceBranch.label,
          state: "all",
          per_page: "100",
        });
      },
    ),
  ),
);

/** Hold the present workflow file at the head and the merge, and this content at the target tip. */
function blobsAt(tip: string | null) {
  return {
    [commits.head]: workflowBlobs.present,
    [commits.targetTip]: tip,
    [commits.merge]: workflowBlobs.present,
  };
}

it.live.each<[string, string | null]>([
  ["has another content", workflowBlobs.earlier],
  ["is missing", null],
])(
  "report a difference when the workflow file at the target tip %s",
  /** The equal file passes first. */
  function reportDifference([, tip]) {
    return onServers(
      Effect.fn(
        /** Change the file at the target tip alone. */
        function* changeTipFile(servers) {
          const sound = yield* inspected(servers);

          expectProvenPass(sound);

          servers.update({
            workflowBlobs: blobsAt(tip),
          });

          const record = yield* inspected(servers);

          expectEqual(partOf(record.workflows), whole(3));

          expectEqual(entriesOf(record), entriesWith(tip));

          expectDoubt(record, "workflowDiffers");
        },
      ),
    )();
  },
);

it.live(
  "read each commit once for two workflow paths and never list a subdirectory",
  onServers(
    Effect.fn(
      /** The second run names a path at which the directory holds only a directory. */
      function* readTwoPaths(servers) {
        const shared = ".github/workflows/shared";

        serveRuns(servers, [
          runBody(),
          {
            ...runBody(8009),
            path: shared,
          },
        ]);

        serveItems(servers, attemptRoute(8009, 1), [], "jobs");

        serveItems(servers, attemptRoute(8009, 2), [], "jobs");

        const record = yield* inspected(servers);

        expectEqual(entriesOf(record), [
          ...entriesWith(),
          workflowEntry(commits.head, null, shared),
          workflowEntry(commits.targetTip, null, shared),
          workflowEntry(commits.merge, null, shared),
        ]);

        expectEqual(timesAsked(servers, changeRoutes.workflowFiles), 3);
      },
    ),
  ),
);

it.live(
  "read no workflow file for a run outside their directory or for a revision",
  onServers(
    Effect.fn(
      /** The sample run below the directory is read first. */
      function* skipWorkflows(servers) {
        yield* inspected(servers);

        const revision = yield* inspected(servers, revisionRequest(commits.head));

        const afterRevision = timesAsked(servers, changeRoutes.workflowFiles);

        serveRuns(servers, [
          {
            ...runBody(),
            path: "dynamic/pages/pages-build-deployment",
          },
        ]);

        const outside = yield* inspected(servers);

        expectEqual([afterRevision, timesAsked(servers, changeRoutes.workflowFiles)], [3, 3]);

        expectEqual(Object.hasOwn(revision, "workflows"), false);

        expectEqual(outside.workflows?.items ?? [], []);
      },
    ),
  ),
);

/** Write one file of the workflow directory in the host's form. */
function directoryFile(path: string = workflow.path) {
  return {
    type: "file",
    path,
    sha: workflowBlobs.present,
  };
}

/** Write the file at a numbered path. */
function otherFile(_item: unknown, index: number) {
  return directoryFile(`.github/workflows/other-${index}.yml`);
}

/** List the given number of workflow files, among them the one of the sample run. */
function directoryOf(length: number) {
  const others = Array.from(
    {
      length: length - 1,
    },
    otherFile,
  );

  return [directoryFile(), ...others];
}

/** Answer the read of the merge with the given answer and every other commit soundly. */
function faultyMergeFiles(fault: Answer): Reply {
  /** Fail the merge alone, which is read last. */
  return function reply({ query }: ServedRequest) {
    return query.ref === commits.merge ? fault : success(directoryOf(1));
  };
}

/** Name the entries that remain without the read of the merge. */
function entriesBeforeMerge() {
  return entriesWith().slice(0, 2);
}

/** Describe a pass that states that the workflow file is unverified. */
const unverifiedPass = {
  status: "passed",
  caveats: ["testedCommitUnknown", "workflowUnverified", "producerUnproven"],
};

it.live.each<[string, Answer, string | undefined]>([
  ["not found", failing(404), "refused"],
  ["refused", failing(403), "refused"],
  ["broken", failing(500), undefined],
  ["malformed", success({}), "invalid"],
])(
  "claim no equal workflow file when one read is %s",
  /** All three reads succeed first and prove equality. */
  function failOneRead([, fault, reason]) {
    return onServers(
      Effect.fn(
        /** Fail the read of the merge. */
        function* failMergeRead(servers) {
          const sound = yield* inspected(servers);

          expectProvenPass(sound);

          servers.api.answerWith(changeRoutes.workflowFiles, faultyMergeFiles(fault));

          const record = yield* inspected(servers);

          expectEqual(partOf(record.workflows), ["truncated", reason, 2]);

          expectEqual(entriesOf(record), entriesBeforeMerge());

          expectFields(judgeChange(record, requiredPolicy), unverifiedPass);
        },
      ),
    )();
  },
);

/** Require a record without a workflow file and a gate that does not pass. */
function expectNoWorkflowFile(record: ChangeInspection, coverage: string, reason: string) {
  expectEqual(partOf(record.workflows), [coverage, reason, 0]);

  expectFields(judgeChange(record, requiredPolicy), {
    status: "inconclusive",
  });
}

it.live(
  "keep no workflow file when a rate limit ends their reads",
  onServers(
    Effect.fn(
      /** Nothing is sent after a rate limit, so the second look does not take place. */
      function* limitMergeRead(servers) {
        const sound = yield* inspected(servers);

        servers.api.answerWith(changeRoutes.workflowFiles, faultyMergeFiles(failing(429)));

        const limited = yield* inspected(servers);

        expectProvenPass(sound);

        expectNoWorkflowFile(limited, "unavailable", "rateLimited");
      },
    ),
  ),
);

it.live(
  "accept 999 entries of the workflow directory and refuse 1000",
  onServers(
    Effect.fn(
      /** The host can cut a directory off at 1000 entries. */
      function* limitDirectory(servers) {
        servers.api.answer(changeRoutes.workflowFiles, success(directoryOf(999)));

        const below = yield* inspected(servers);

        servers.api.answer(changeRoutes.workflowFiles, success(directoryOf(1000)));

        const atLimit = yield* inspected(servers);

        expectEqual(partOf(below.workflows), whole(3));

        expectProvenPass(below);

        expectEqual(partOf(atLimit.workflows), ["unavailable", "invalid", 0]);

        expectFields(judgeChange(atLimit, requiredPolicy), unverifiedPass);
      },
    ),
  ),
);

/** Detect the read of the workflow files of the merge. */
function isMergeWorkflowRead({ route, query }: ServedRequest) {
  return route === changeRoutes.workflowFiles && query.ref === commits.merge;
}

it.live(
  "keep no workflow file when the call limit ends their reads",
  onServers(
    Effect.fn(
      /** The limit allows every request before the read of the merge. */
      function* exhaustBeforeMerge(servers) {
        const sound = yield* inspected(servers);

        const calls = servers.api.requests().findIndex(isMergeWorkflowRead);

        const limited = yield* inspected(servers, limitedRequest(calls));

        expectProvenPass(sound);

        expectNoWorkflowFile(limited, "truncated", "limit");
      },
    ),
  ),
);

/** Advance the target branch. */
function moveTargetTip(servers: ChangeServers) {
  servers.update({
    targetTip: commits.movedTip,
  });
}

/** Prepare another merge. */
function replaceMerge(servers: ChangeServers) {
  servers.update({
    merge: syntheticCommit("e6"),
  });
}

/** Push another commit. */
function moveHeadAway(servers: ChangeServers) {
  servers.update({
    head: commits.movedHead,
  });
}

/** Refuse every later read of the change. */
function refuseChange(servers: ChangeServers) {
  servers.api.answer(changeRoutes.change, failing(403));
}

it.live.each<[string, (servers: ChangeServers) => void, unknown[], object | undefined]>([
  ["the target tip moves", moveTargetTip, ["unavailable", "changed", 0], undefined],
  ["another merge replaces the first", replaceMerge, ["unavailable", "changed", 0], sampleOrigin()],
  ["the head moves", moveHeadAway, ["unavailable", "changed", 0], undefined],
  ["the second look is refused", refuseChange, ["forbidden", "refused", 0], undefined],
])(
  "settle the workflow files and the origin when %s",
  /** The move happens after the workflow files were read. */
  function settleMove([, move, workflows, origin]) {
    return onServers(
      Effect.fn(
        /** Move while the origin is read. */
        function* moveDuringOrigin(servers) {
          const sound = yield* inspected(servers);

          /** Apply the move of this case. */
          function apply() {
            move(servers);
          }

          const next = timesAsked(servers, changeRoutes.events) + 1;

          servers.api.runStepAt(changeRoutes.events, next, apply);

          const record = yield* inspected(servers);

          expectEqual([partOf(sound.workflows), sound.origin], [whole(3), sampleOrigin()]);

          expectEqual(partOf(record.workflows), workflows);

          expectEqual(Object.hasOwn(record, "origin"), origin !== undefined);

          expectEqual(record.origin, origin);
        },
      ),
    )();
  },
);

/** Describe a judgement that passes, whatever its caveats are. */
const anyPass = {
  status: "passed",
};

/** Describe a judgement that one finding keeps from passing. */
function doubtFor(code: string) {
  return {
    status: "inconclusive",
    reasons: [
      {
        code,
      },
    ],
  };
}

it.live.each<[string, unknown[], number | null, object]>([
  ["a change of the target", [eventBody("base_ref_changed", 12)], Date.parse(moment(12)), anyPass],
  [
    "an automatic change of the target",
    [eventBody("automatic_base_change_succeeded", 13)],
    Date.parse(moment(13)),
    anyPass,
  ],
  [
    "the newest of two changes",
    [eventBody("base_ref_changed", 18), eventBody("automatic_base_change_succeeded", 12)],
    Date.parse(moment(18)),
    doubtFor("targetChanged"),
  ],
  [
    "no change for other events",
    [eventBody("labeled", 30), eventBody("base_ref_force_pushed", 31)],
    null,
    anyPass,
  ],
])(
  "record %s from the events",
  /** The run is created at minute 14. */
  function recordRetarget([, events, retargetedAt, judgement]) {
    return onServers(
      Effect.fn(
        /** Serve these events. */
        function* readEvents(servers) {
          servers.update({
            events,
          });

          const record = yield* inspected(servers);

          expectEqual(record.origin, {
            ...sampleOrigin(),
            retargetedAt,
          });

          expectFields(judgeChange(record, requiredPolicy), judgement);
        },
      ),
    )();
  },
);

/** Write an event that does not concern the target. */
function labelEvent() {
  return eventBody("labeled", 20);
}

/** List the given number of events that do not concern the target. */
function labelEvents(length: number) {
  return Array.from(
    {
      length,
    },
    labelEvent,
  );
}

it.live(
  "count a change of the target on the second page of events",
  onServers(
    Effect.fn(
      /** The first page alone shows no change. */
      function* readSecondPage(servers) {
        servers.update({
          events: labelEvents(100),
        });

        const without = yield* inspected(servers);

        servers.update({
          events: [...labelEvents(100), eventBody("base_ref_changed", 12)],
        });

        const record = yield* inspected(servers);

        expectEqual(without.origin?.retargetedAt, null);

        expectEqual(record.origin?.retargetedAt, Date.parse(moment(12)));

        expectEqual(pagesOf(servers, changeRoutes.events), ["1", "1", "2"]);
      },
    ),
  ),
);

/** Describe a change that was closed before the inspected one was opened. */
function closedEarlierBody() {
  return {
    ...siblingBody({
      number: 8,
      closedAt: "2026-01-05T09:59:00Z",
    }),
    created_at: "2026-01-05T09:00:00Z",
  };
}

it.live.each<[string, unknown, number[]]>([
  [
    "an open change",
    siblingBody({
      number: 8,
      closedAt: null,
    }),
    [8],
  ],
  [
    "a change closed after the opening",
    siblingBody({
      number: 8,
      closedAt: moment(12),
    }),
    [8],
  ],
  [
    "a change closed at the opening",
    siblingBody({
      number: 8,
      closedAt: moment(10),
    }),
    [8],
  ],
  ["a change closed before the opening", closedEarlierBody(), []],
  [
    "a change of another head",
    siblingBody({
      number: 8,
      head: commits.previousHead,
      closedAt: null,
    }),
    [],
  ],
])(
  "judge %s with the same source branch",
  /** Only a change that can share the runs of the head is listed. */
  function judgeSibling([, sibling, otherChanges]) {
    return onServers(
      Effect.fn(
        /** Serve this change beside the inspected one. */
        function* readSibling(servers) {
          servers.update({
            siblings: [sibling],
          });

          const record = yield* inspected(servers);

          expectEqual(record.origin, {
            ...sampleOrigin(),
            otherChanges,
          });

          const judgement = otherChanges.length === 0 ? anyPass : doubtFor("otherChange");

          expectFields(judgeChange(record, requiredPolicy), judgement);
        },
      ),
    )();
  },
);

/** Count the reads of both lists that show the origin. */
function originReads(servers: ChangeServers) {
  return [timesAsked(servers, changeRoutes.events), timesAsked(servers, changeRoutes.changes)];
}

it.live(
  "read neither list of the origin when every run tested the listed commit",
  onServers(
    Effect.fn(
      /** The pull request run is inspected first and needs both lists. */
      function* skipOrigin(servers) {
        yield* inspected(servers);

        const needed = originReads(servers);

        serveRuns(servers, [runBody(workflow.runId, 2, "push")]);

        const record = yield* inspected(servers);

        expectEqual(
          [needed, originReads(servers)],
          [
            [1, 1],
            [1, 1],
          ],
        );

        expectEqual(Object.hasOwn(record, "origin"), false);
      },
    ),
  ),
);

/** Change nothing, so that the sample stays within every limit. */
function keepSample() {}

/** Refuse the events of the change. */
function refuseEvents(servers: ChangeServers) {
  servers.api.answer(changeRoutes.events, failing(403));
}

/** Refuse the list of changes. */
function refuseChanges(servers: ChangeServers) {
  servers.api.answer(changeRoutes.changes, failing(403));
}

/** Serve as many events as five pages hold. */
function fillEventPages(servers: ChangeServers) {
  servers.update({
    events: labelEvents(500),
  });
}

/** Serve one event more than five pages hold. */
function overflowEventPages(servers: ChangeServers) {
  servers.update({
    events: labelEvents(501),
  });
}

/** Write a change of another head under a number of its own. */
function unrelatedChange(_item: unknown, index: number) {
  return siblingBody({
    number: index + 8,
    head: commits.previousHead,
    closedAt: null,
  });
}

/** Serve this many other changes beside the inspected one. */
function serveOtherChanges(servers: ChangeServers, length: number) {
  servers.update({
    siblings: Array.from(
      {
        length,
      },
      unrelatedChange,
    ),
  });
}

/** Serve as many changes as two pages hold. */
function fillChangePages(servers: ChangeServers) {
  serveOtherChanges(servers, 199);
}

/** Serve one change more than two pages hold. */
function overflowChangePages(servers: ChangeServers) {
  serveOtherChanges(servers, 200);
}

/** Serve a list of changes that lacks the inspected one. */
function omitOwnChange(servers: ChangeServers) {
  serveItems(servers, changeRoutes.changes, []);
}

/** Serve the change with its source branch and without the label of that branch. */
function omitSourceLabel(servers: ChangeServers) {
  servers.api.answer(
    changeRoutes.change,
    success({
      ...unchangedChangeBody(),
      head: {
        sha: commits.head,
        ref: sourceBranch.ref,
        repo: {
          id: 702,
        },
      },
    }),
  );
}

it.live.each<[string, (servers: ChangeServers) => void, (servers: ChangeServers) => void]>([
  ["the events are refused", keepSample, refuseEvents],
  ["the list of changes is refused", keepSample, refuseChanges],
  ["the events exceed five pages", fillEventPages, overflowEventPages],
  ["the changes exceed two pages", fillChangePages, overflowChangePages],
  ["the list lacks this change", keepSample, omitOwnChange],
  ["the source label is unknown", keepSample, omitSourceLabel],
])(
  "leave the origin unknown when %s",
  /** The origin is known directly within the limit. */
  function leaveUnknown([, within, beyond]) {
    return onServers(
      Effect.fn(
        /** Inspect on both sides of the limit. */
        function* crossLimit(servers) {
          within(servers);

          const sound = yield* inspected(servers);

          beyond(servers);

          const record = yield* inspected(servers);

          expectEqual(sound.origin, sampleOrigin());

          expectProvenPass(sound);

          expectEqual(Object.hasOwn(record, "origin"), false);

          expectDoubt(record, "runOriginUnknown");
        },
      ),
    )();
  },
);

/** Find the places of the requests for some routes among all requests. */
function placesOf({ api }: ChangeServers, routes: readonly string[]) {
  const places: number[] = [];

  for (const [place, { route }] of api.requests().entries()) {
    if (routes.includes(route)) {
      places.push(place);
    }
  }

  return places;
}

/** Require that each group of routes was asked, and completely before the next one. */
function expectOrder(servers: ChangeServers, groups: readonly (readonly string[])[]) {
  let previous = -1;

  for (const routes of groups) {
    const places = placesOf(servers, routes);

    expect(places).not.toEqual([]);

    expect(Math.min(...places)).toBeGreaterThan(previous);

    previous = Math.max(...places);
  }
}

it.live(
  "read the work before the discussions and the logs last",
  onServers(
    Effect.fn(
      /** The second look at the work ends before the first discussion is asked. */
      function* orderReads(servers) {
        yield* inspected(servers);

        const work = [
          changeRoutes.checks(commits.head),
          changeRoutes.statuses(commits.head),
          changeRoutes.runs,
          changeRoutes.jobs(1),
          changeRoutes.jobs(2),
        ];

        const discussions = [
          changeRoutes.reviews,
          changeRoutes.threadComments,
          changeRoutes.comments,
        ];

        const log = changeRoutes.log(failedJobId);

        expectOrder(servers, [[changeRoutes.files], work, discussions, [log]]);

        const jobs = placesOf(servers, [changeRoutes.jobs(1), changeRoutes.jobs(2)]);

        const workflows = placesOf(servers, [changeRoutes.workflowFiles]);

        const origin = placesOf(servers, [changeRoutes.events, changeRoutes.changes]);

        const lastChange = placesOf(servers, [changeRoutes.change]).at(-1);

        expect(Math.min(...workflows)).toBeGreaterThan(Math.max(...jobs));

        expect(Math.min(...origin)).toBeGreaterThan(Math.max(...workflows));

        expect(lastChange).toBeGreaterThan(Math.max(...placesOf(servers, discussions)));

        expectEqual(servers.api.requests().at(-1)?.route, log);
      },
    ),
  ),
);

it.live(
  "keep the compared time before the logs when the head moves during one",
  onServers(
    Effect.fn(
      /** Nothing is compared after the log, so the record must not claim it. */
      function* moveDuringLog(servers) {
        const times = {
          log: -Infinity,
        };

        /** Push another commit and note the time. */
        function push() {
          times.log = Date.now();

          moveHeadAway(servers);
        }

        servers.api.runStepAt(changeRoutes.log(failedJobId), 1, push);

        const record = yield* inspected(servers);

        expect(record.comparedAt).toBeLessThanOrEqual(times.log);

        expectEqual(record.candidate, sampleCandidate());

        expectEqual(partsOf(record), sampleParts());

        expectEqual(servers.api.requests().at(-1)?.route, changeRoutes.log(failedJobId));
      },
    ),
  ),
);

/** Name the largest number of items that the pages of each list of a discussion hold. */
const fullLists = {
  reviews: 500,
  threadComments: 1000,
  comments: 500,
};

/** Write as many items as a list holds, the first with a text of its own. */
function fullList<T>(length: number, write: (id: number, body: string) => T, texts: LongTexts) {
  /** Number the items. */
  function writeItem(_item: unknown, index: number) {
    return write(10_000 + index, index === 0 ? texts.first : texts.other);
  }

  return Array.from(
    {
      length,
    },
    writeItem,
  );
}

/** Name the texts of a full list. */
type LongTexts = {
  /** Hold the text of the first item. */
  readonly first: string;

  /** Hold the text of every other item. */
  readonly other: string;
};

/** Write one review with a text. */
function writtenReview(id: number, body: string) {
  return {
    ...reviewBody(id),
    body,
  };
}

/** Write one comment on a line with a text. */
function writtenThread(id: number, body: string) {
  return {
    ...threadBody(id, 11),
    body,
  };
}

/** Fill every list of the discussions up to its page limit with these texts. */
function fillDiscussions(servers: ChangeServers, texts: LongTexts) {
  const reviews = fullList(fullLists.reviews, writtenReview, texts);

  const threads = fullList(fullLists.threadComments, writtenThread, texts);

  const comments = fullList(fullLists.comments, commentBody, texts);

  serveItems(servers, changeRoutes.reviews, reviews);

  serveItems(servers, changeRoutes.threadComments, threads);

  serveItems(servers, changeRoutes.comments, comments);
}

/** Describe any item with a text. */
type Textual = {
  /** Hold the text. */
  readonly body: string;
};

/** Read the text of one item. */
function textOf({ body }: Textual) {
  return body;
}

/** Read the texts of one discussion. */
function textsOfThread({ comments }: Thread) {
  return comments.map(textOf);
}

/** List every text of the discussions of a record. */
function discussionTexts({ reviews, threads, comments }: ChangeInspection) {
  return [
    ...(reviews?.items.map(textOf) ?? []),
    ...(threads?.items.flatMap(textsOfThread) ?? []),
    ...(comments?.items.map(textOf) ?? []),
  ];
}

/** Count the bytes of a text. */
function bytesOf(text: string) {
  return Buffer.byteLength(text);
}

/** Add two numbers of bytes. */
function addBytes(total: number, bytes: number) {
  return total + bytes;
}

/** Describe the sample with full lists of discussions in the given coverage. */
function fullParts(coverage: string, reason: string | undefined) {
  return {
    ...sampleParts(),
    reviews: [coverage, reason, fullLists.reviews],
    threads: [coverage, reason, fullLists.threadComments],
    comments: [coverage, reason, fullLists.comments],
  };
}

it.live(
  "cut long discussions to their limits and keep every item and all the work",
  onServers(
    Effect.fn(
      /** Short texts in lists of the same length stay complete. */
      function* limitDiscussions(servers) {
        fillDiscussions(servers, {
          first: "word ".repeat(4000),
          other: "word ".repeat(200),
        });

        const long = yield* inspected(servers);

        fillDiscussions(servers, {
          first: "short",
          other: "short",
        });

        const short = yield* inspected(servers);

        const sizes = discussionTexts(long).map(bytesOf);

        expectEqual(partsOf(short), fullParts("complete", undefined));

        expectEqual(partsOf(long), fullParts("truncated", "limit"));

        expect(Math.max(...sizes)).toBe(16 * 1024);

        expect(sizes.reduce(addBytes, 0)).toBe(256 * 1024);
      },
    ),
  ),
);

it.live(
  "leave no part of a credential that crosses the border of the cut",
  onServers(
    Effect.fn(
      /** The same token far from the border is replaced as a whole. */
      function* cutCredential(servers) {
        const token = `ghp_${"Z".repeat(36)}`;

        const filler = `${"a".repeat(16 * 1024 - 11)} `;

        serveItems(servers, changeRoutes.comments, [
          commentBody(6301, `${filler}${token} end`),
          commentBody(6302, `near ${token} end`),
        ]);

        const record = yield* inspected(servers);

        const crossing = commentOf(record, "6301")?.body ?? "";

        expectFields(commentOf(record, "6302"), {
          body: "near [redacted] end",
        });

        expect(crossing.startsWith(filler)).toBe(true);

        expect(bytesOf(crossing)).toBeLessThanOrEqual(16 * 1024);

        expect(JSON.stringify(record)).not.toContain("ghp_");
      },
    ),
  ),
);

/** Inspect soundly, then again with a move at the first request for this route. */
const inspectedAround = Effect.fn(function* (
  servers: ChangeServers,
  route: string,
  move: (servers: ChangeServers) => void,
) {
  const sound = yield* inspected(servers);

  const next = timesAsked(servers, route) + 1;

  /** Apply the move. */
  function apply() {
    move(servers);
  }

  servers.api.runStepAt(route, next, apply);

  const record = yield* inspected(servers);

  return {
    sound,
    record,
  };
});

it.live(
  "discard every part when the head moves during the discussions",
  onServers(
    Effect.fn(
      /** The inspection before the move is complete. */
      function* moveDuringReviews(servers) {
        const { sound, record } = yield* inspectedAround(
          servers,
          changeRoutes.reviews,
          moveHeadAway,
        );

        expectEqual(partsOf(sound), sampleParts());

        expectEqual(partsOf(record), emptyParts("unavailable", "changed"));

        expectEqual(partOf(record.workflows), ["unavailable", "changed", 0]);

        expectEqual(Object.hasOwn(record, "origin"), false);
      },
    ),
  ),
);

it.live(
  "discard files and workflow files when the tip moves during the discussions",
  onServers(
    Effect.fn(
      /** The parts of the head stay. */
      function* advanceDuringReviews(servers) {
        const { sound, record } = yield* inspectedAround(
          servers,
          changeRoutes.reviews,
          moveTargetTip,
        );

        expectEqual(partsOf(sound), sampleParts());

        expectEqual(partsOf(record), {
          ...sampleParts(),
          files: ["unavailable", "changed", 0],
        });

        expectEqual(partOf(record.workflows), ["unavailable", "changed", 0]);

        expectEqual(record.candidate, {
          ...sampleCandidate(),
          targetTip: null,
          comparisonBase: null,
          mergeSha: null,
        });
      },
    ),
  ),
);

it.live.each<[string, number, unknown[]]>([
  ["refused", 403, ["forbidden", "refused", 0]],
  ["broken", 500, ["unavailable", undefined, 0]],
])(
  "empty the discussions alone when the read after them is %s",
  /** The second look before them succeeded, so every other part stays. */
  function failConfirmation([, status, discussion]) {
    return onServers(
      Effect.fn(
        /** Fail the read of the change from the first discussion on. */
        function* failAfterReviews(servers) {
          /** Fail every later read of the change. */
          function fail() {
            servers.api.answer(changeRoutes.change, failing(status));
          }

          const { sound, record } = yield* inspectedAround(servers, changeRoutes.reviews, fail);

          expectEqual(partsOf(sound), sampleParts());

          expectEqual(partsOf(record), {
            ...sampleParts(),
            reviews: discussion,
            threads: discussion,
            comments: discussion,
          });

          expectEqual(record.candidate, sampleCandidate());

          expectEqual([partOf(record.workflows), record.origin], [whole(3), sampleOrigin()]);
        },
      ),
    )();
  },
);

/** Give the path of the target to another repository. */
function replaceTarget(servers: ChangeServers) {
  servers.update({
    targetId: "799",
  });
}

/** Let the change come from another repository. */
function replaceSource(servers: ChangeServers) {
  servers.update({
    sourceId: "798",
  });
}

/** Name the outcome of a call whose repositories are not the verified ones. */
const otherRepository = {
  _tag: "RepositoryFailure",
  reason: "Changed",
};

/** Count the reads of the change before the first list of files, of which the last opens it. */
function readsBeforeFiles({ api }: ChangeServers) {
  const requests = api.requests();

  /** Detect the list of files. */
  function asksFiles({ route }: ServedRequest) {
    return route === changeRoutes.files;
  }

  /** Detect a read of the change. */
  function asksChange({ route }: ServedRequest) {
    return route === changeRoutes.change;
  }

  return requests.slice(0, requests.findIndex(asksFiles)).filter(asksChange).length;
}

/** Choose the request at which a repository changes, from the log of one sound inspection. */
type RequestChoice = (servers: ChangeServers) => readonly [string, number];

/** Choose the read of the change that opens it in the next inspection. */
function atOpening(servers: ChangeServers): readonly [string, number] {
  const next = timesAsked(servers, changeRoutes.change) + readsBeforeFiles(servers);

  return [changeRoutes.change, next];
}

/** Choose the first request of a route in the next inspection. */
function atRoute(route: string): RequestChoice {
  /** Count from the requests of the sound inspection. */
  return function choose(servers) {
    return [route, timesAsked(servers, route) + 1];
  };
}

const repositoryMoves: readonly [string, (servers: ChangeServers) => void][] = [
  ["target", replaceTarget],
  ["source", replaceSource],
];

const changeMoments: readonly [string, RequestChoice][] = [
  ["at the opening", atOpening],
  ["during the files", atRoute(changeRoutes.files)],
  ["before the second look", atRoute(changeRoutes.jobs(2))],
  ["during the discussions", atRoute(changeRoutes.reviews)],
];

/** Pair each replaced repository with each time of the replacement. */
function replacementCases() {
  const cases: [string, string, (servers: ChangeServers) => void, RequestChoice][] = [];

  for (const [side, replace] of repositoryMoves) {
    for (const [time, choose] of changeMoments) {
      cases.push([side, time, replace, choose]);
    }
  }

  return cases;
}

it.live.each(replacementCases())(
  "fail the whole call when the %s repository changes %s",
  /** The inspection before it names both verified repositories. */
  function replaceRepository([, , replace, choose]) {
    return onServers(
      Effect.fn(
        /** Replace the repository at the chosen request. */
        function* replaceDuringCall(servers) {
          const sound = yield* inspected(servers);

          const [route, time] = choose(servers);

          /** Replace the repository. */
          function apply() {
            replace(servers);
          }

          servers.api.runStepAt(route, time, apply);

          expectFields(sound.candidate, {
            targetRepositoryId: changeIdentities.repositoryId,
            sourceRepositoryId: changeIdentities.forkId,
          });

          yield* refused(inspection(servers), otherRepository);
        },
      ),
    )();
  },
);

it.live(
  "fail a revision when another repository takes its path before the second look",
  onServers(
    Effect.fn(
      /** The inspection before it names the verified repository. */
      function* replaceForRevision(servers) {
        const request = revisionRequest(commits.head);

        const sound = yield* inspected(servers, request);

        const next = timesAsked(servers, changeRoutes.jobs(2)) + 1;

        /** Replace the repository. */
        function apply() {
          replaceTarget(servers);
        }

        servers.api.runStepAt(changeRoutes.jobs(2), next, apply);

        expectFields(sound.candidate, {
          targetRepositoryId: changeIdentities.repositoryId,
        });

        yield* refused(inspection(servers, request), otherRepository);
      },
    ),
  ),
);

it.live(
  "empty every part of a revision when the read of its identity fails",
  onServers(
    Effect.fn(
      /** The repository is read soundly for the target and fails afterwards. */
      function* failIdentityRead(servers) {
        const request = revisionRequest(commits.head);

        const sound = yield* inspected(servers, request);

        const next = timesAsked(servers, changeRoutes.jobs(2)) + 1;

        /** Fail every later read of the repository. */
        function fail() {
          servers.api.answer(changeRoutes.repository, failing(500));
        }

        servers.api.runStepAt(changeRoutes.jobs(2), next, fail);

        const record = yield* inspected(servers, request);

        const empty = ["unavailable", undefined, 0];

        expectEqual(partOf(sound.checks), whole(5));

        expectEqual(partsOf(record), {
          checks: empty,
          statuses: empty,
          runs: empty,
          jobs: empty,
        });
      },
    ),
  ),
);

/** Fill a digest key of 32 equal bytes. */
function digestKeyOf(byte: number) {
  return new Uint8Array(32).fill(byte);
}

/** Run an inspection whose reader digests hidden texts with this key, or with its own one. */
function inspectedWithKey(servers: ChangeServers, digestKey?: Uint8Array) {
  const options = digestKey
    ? {
        digestKey,
      }
    : {};

  const reader = githubChanges(servers.instance, options);

  /** Take the record without the binding. */
  function recordOf({ value }: Effect.Success<ReturnType<typeof inspection>>) {
    return value;
  }

  return inspectChange(servers.host(), reader, changeRequest()).pipe(
    Effect.map(recordOf),
    Effect.result,
    Effect.map(expectAccepted),
  );
}

/** Write a comment whose text hides this password. */
function secretComment(password: string) {
  return commentBody(6301, `API_TOKEN=${password}`);
}

/** Read the digest of the first comment. */
function commentDigest({ comments }: ChangeInspection) {
  return comments?.items.at(0)?.citation.digest;
}

it.live(
  "cite a hidden text by a digest that only its key and its original text give",
  onServers(
    Effect.fn(
      /** An equal text under the same key is the control for an edit and for another key. */
      function* digestHiddenText(servers) {
        const key = digestKeyOf(1);

        serveItems(servers, changeRoutes.comments, [secretComment("first-password")]);

        const first = yield* inspectedWithKey(servers, key);

        const again = yield* inspectedWithKey(servers, key);

        const otherKey = yield* inspectedWithKey(servers, digestKeyOf(2));

        serveItems(servers, changeRoutes.comments, [secretComment("second-password")]);

        const edited = yield* inspectedWithKey(servers, key);

        expectEqual(commentDigest(again), commentDigest(first));

        expect(commentDigest(edited)).not.toBe(commentDigest(first));

        expect(commentDigest(otherKey)).not.toBe(commentDigest(first));

        // The plain digest of the right guess would confirm the password.
        expect(commentDigest(first)).not.toBe(jsonDigest(secretComment("first-password")));
      },
    ),
  ),
);

/** Write a comment on a line with its fields in the order of the decoded entry. */
function orderedThread(id: number, body: string) {
  const { user, path, line, original_line, commit_id, original_commit_id, created_at, updated_at } =
    threadBody(id, 11);

  return {
    id,
    user,
    body,
    created_at,
    updated_at,
    path,
    line,
    original_line,
    commit_id,
    original_commit_id,
  };
}

/** Write one review, comment on a line and comment with the same text. */
function writtenEntries(body: string) {
  return [writtenReview(6101, body), orderedThread(6201, body), commentBody(6301, body)];
}

/** Serve one item of each kind of discussion. */
function serveEntries(servers: ChangeServers, body: string) {
  const [review, thread, comment] = writtenEntries(body);

  serveItems(servers, changeRoutes.reviews, [review]);

  serveItems(servers, changeRoutes.threadComments, [thread]);

  serveItems(servers, changeRoutes.comments, [comment]);
}

/** List the digests of the discussions in the order of the written entries. */
function discussionDigests({ reviews, threads, comments }: ChangeInspection) {
  return [reviews, threads, comments].map(firstDigest);
}

/** Read the digest of the first item of a part. */
function firstDigest(section: Section<Cited> | undefined) {
  return section?.items.at(0)?.citation.digest;
}

it.live(
  "key the digest of each kind of hidden text and keep that of an open one",
  onServers(
    Effect.fn(
      /** An open text has the plain digest with a given key and without one. */
      function* digestEachKind(servers) {
        const open = "No credential here";

        const hidden = "API_TOKEN=first-password";

        serveEntries(servers, open);

        const keyed = yield* inspectedWithKey(servers, digestKeyOf(1));

        const unkeyed = yield* inspectedWithKey(servers);

        serveEntries(servers, hidden);

        const secret = yield* inspectedWithKey(servers, digestKeyOf(1));

        const plainOpen = writtenEntries(open).map(jsonDigest);

        const plainHidden = writtenEntries(hidden).map(jsonDigest);

        expectEqual(discussionDigests(keyed), plainOpen);

        expectEqual(discussionDigests(unkeyed), plainOpen);

        for (const [kind, digest] of discussionDigests(secret).entries()) {
          expect(digest).not.toBe(plainHidden[kind]);
        }
      },
    ),
  ),
);

it.live.each<[string, string]>([
  ["head", commits.head],
  ["target tip", commits.targetTip],
])(
  "claim no equal workflow file when the read of the %s fails",
  /** All reads succeed first and prove equality. */
  function failCommitRead([, failed]) {
    return onServers(
      Effect.fn(
        /** Fail the read of this commit alone. */
        function* failWorkflowRead(servers) {
          const sound = yield* inspected(servers);

          /** Answer the failed commit with an error and every other one soundly. */
          function reply({ query }: ServedRequest) {
            return query.ref === failed ? failing(500) : success(directoryOf(1));
          }

          servers.api.answerWith(changeRoutes.workflowFiles, reply);

          const record = yield* inspected(servers);

          expectProvenPass(sound);

          expect(record.workflows?.items.map(commitOfEntry)).not.toContain(failed);

          expect(record.workflows?.coverage).not.toBe("complete");

          expect(judgeChange(record, requiredPolicy)).not.toMatchObject({
            status: "passed",
            caveats: expect.not.arrayContaining(["workflowUnverified"]),
          });
        },
      ),
    )();
  },
);

/** Read the commit of one workflow entry. */
function commitOfEntry({ commit }: WorkflowFile) {
  return commit;
}
