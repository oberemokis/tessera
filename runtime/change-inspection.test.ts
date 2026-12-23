import { expect, it } from "@effect/vitest";
import { Effect, Result, Schema as S } from "effect";
import { judgeChange, type GatePolicy } from "../evaluation/change-gate.ts";
import { inspectHostBudget } from "../orchestration/preflight.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  accounts,
  apps,
  changeReference,
  changeRoutes,
  changeServers,
  checkBody,
  commits,
  fileCount,
  jobBody,
  logSecretMarker,
  moment,
  otherBranch,
  revisionReference,
  syntheticCommit,
  targetBranch,
  tokenMarker,
  workflow,
  type ChangeServers,
  type Reply,
  type ServedRequest,
} from "./change-inspection-fixture.ts";
import {
  ChangeInspection,
  inspectChange,
  type Check,
  type Citation,
  type InspectionRequest,
  type Job,
  type Review,
  type Section,
  type Thread,
} from "./change-inspection.ts";
import { githubChanges } from "./github-changes.ts";
import { firstSite, success, type Answer } from "./repository-host-fixture.ts";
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

/** Describe the complete sample after the second look failed. */
function doubtedParts(reason: string) {
  /** Keep the number of items of one part. */
  function doubted(count: number) {
    return ["truncated", reason, count];
  }

  return {
    files: doubted(fileCount),
    reviews: doubted(2),
    threads: doubted(2),
    comments: doubted(2),
    checks: doubted(5),
    statuses: doubted(2),
    runs: doubted(1),
    jobs: doubted(4),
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
function statusBody(id: number, state: string) {
  return {
    id,
    context: "deploy/preview",
    state,
    creator: accounts.automation,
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
    head: {
      sha: commits.head,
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
  "report an unverified workflow for files of an older target commit",
  onServers(
    Effect.fn(
      /** The head contains the tip, but the files are compared with what the change names. */
      function* judgeOlderTarget(servers) {
        serveRuns(servers, [runBody(workflow.runId, 2, "push")]);

        const older = yield* inspected(servers);

        expectPushPass(older, ["workflowUnverified"]);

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
  "keep earlier pages when the call limit ends a list",
  onServers(
    Effect.fn(
      /** The limit allows every request before the second page of files. */
      function* exhaustCalls(servers) {
        const sound = yield* inspected(servers);

        const limited = yield* inspected(servers, limitedRequest(callsBeforeSecondPage(servers)));

        expectEqual(partOf(sound.files), whole(fileCount));

        expectEqual(partOf(limited.files), ["truncated", "limit", 100]);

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
    caveats: ["testedCommitUnknown", "workflowUnverified"],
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

        servers.api.runStepAt(changeRoutes.reviews, 1, push);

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

        servers.api.runStepAt(changeRoutes.reviews, 1, advance);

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

        servers.api.runStepAt(changeRoutes.reviews, 1, rename);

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

        servers.api.runStepAt(changeRoutes.reviews, 1, withdraw);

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

        expectEqual(timesAsked(servers, changeRoutes.branch), 3);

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

it.live.each<[string, number, string]>([
  ["refused", 403, "refused"],
  ["limited", 429, "rateLimited"],
])(
  "keep the items when the second look is %s",
  /** The complete parts become doubtful and do not pass. */
  function failSecondLook([, status, reason]) {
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

          expectEqual(partsOf(record), doubtedParts(reason));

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

        servers.api.runStepAt(changeRoutes.reviews, 2, revert);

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

        servers.api.runStepAt(changeRoutes.reviews, 2, restore);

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

        servers.api.runStepAt(changeRoutes.reviews, 2, move);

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
