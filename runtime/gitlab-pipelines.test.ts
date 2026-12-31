import { expect, it } from "@effect/vitest";
import { Clock, Effect, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import {
  judgeChange,
  type GateReason,
  type GateResult,
  type RequiredCheck,
} from "../evaluation/change-gate.ts";
import { commits, logSecretMarker } from "./change-inspection-fixture.ts";
import {
  ChangeInspection,
  type Pipeline,
  type PipelineJob,
  type Progress,
  type Conclusion,
} from "./change-inspection.ts";
import { gitlabPipelines } from "./gitlab-pipelines.ts";
import { inspectPipelines, type PipelineOptions } from "./pipeline-collection.ts";
import {
  redirect,
  repositoryServers,
  secondSite,
  success,
  syntheticToken,
  type Answer,
  type LoopbackServer,
} from "./repository-host-fixture.ts";
import type { RepositoryHost, RepositoryLookup } from "./repository-host.ts";

/** Describe one file of the diff list. */
type WireFile = {
  /** Path before the change. */
  readonly old_path: string;
  /** Path after the change. */
  readonly new_path: string;
  /** Mode before the change. */
  readonly a_mode: string;
  /** Mode after the change. */
  readonly b_mode: string;
  /** Whether the file is new. */
  readonly new_file: boolean;
  /** Whether the file was renamed. */
  readonly renamed_file: boolean;
  /** Whether the file was deleted. */
  readonly deleted_file: boolean;
  /** Whether the host considers the file generated. */
  readonly generated_file: boolean;
  /** Whether the host left out the text to keep the answer small. */
  readonly collapsed: boolean;
  /** Whether the text is too large to be sent. */
  readonly too_large: boolean;
  /** Changed lines in unified form. */
  readonly diff: string;
};

/** Describe one pipeline as GitLab reports it. */
type WirePipeline = {
  /** Identifier, which rises with every new pipeline. */
  readonly id: number;
  /** Number within the project. */
  readonly iid: number;
  /** Project that runs the pipeline. */
  readonly project_id: number;
  /** Commit that the pipeline runs for. */
  readonly sha: string;
  /** Reference that the pipeline runs for. */
  readonly ref: string;
  /** State of the pipeline. */
  readonly status: string;
  /** What started the pipeline. */
  readonly source: string;
  /** Page of the pipeline. */
  readonly web_url: string;
};

/** Describe one job as GitLab lists it. */
type WireJob = {
  /** Identifier of this attempt. */
  readonly id: number;
  /** Name that every attempt keeps. */
  readonly name: string;
  /** Stage of the job. */
  readonly stage: string;
  /** State of the job. */
  readonly status: string;
  /** Whether the pipeline can pass without the job. */
  readonly allow_failure: boolean;
  /** Reason of a failure. */
  readonly failure_reason?: string;
  /** Pipeline that holds the job. */
  readonly pipeline: {
    /** Identifier of the pipeline. */
    readonly id: number;
    /** Project of the pipeline. */
    readonly project_id: number;
    /** Commit of the pipeline. */
    readonly sha: string;
  };
  /** Page of the job. */
  readonly web_url: string;
};

/** Describe one job that starts another pipeline. */
type WireTrigger = WireJob & {
  /** Started pipeline, or null when nothing started. */
  readonly downstream_pipeline: WirePipeline | null;
};

/** Change the world directly before one answer. */
type Planned = {
  /** Name of the resource. */
  readonly resource: string;
  /** Number of the read of this resource, starting at one. */
  readonly arrival: number;
  /** Change to apply. */
  readonly change: () => void;
};

/** Hold everything the second server knows. A test changes it before or during a collection. */
type World = {
  /** Web origin of the installation. */
  readonly origin: string;
  /** Newest commit of the merge request. */
  head: string;
  /** Newest commit of the target branch. */
  targetTip: string;
  /** Project that the merge request comes from. */
  sourceProjectId: number;
  /** Identifier of the newest version of the merge request. */
  versionId: number;
  /** Count that the host reports instead of the number of files, or null. */
  changesCount:
    /** Text such as a number followed by a plus sign. */
    | string
    /** The count follows from the files. */
    | null;
  /** Whether the host names no count of files at all. */
  hidesFileCount: boolean;
  /** Count that the version reports on its own, or null. */
  versionCount:
    /** Text such as a number followed by a plus sign. */
    | string
    /** The version counts like the merge request. */
    | null;
  /** Head that the newest version names on its own, or null. */
  versionHead:
    /** Commit that the version names. */
    | string
    /** The version names the head of the merge request. */
    | null;
  /** Number that the merge request answers with. */
  changeNumber: number;
  /** Project that the merge request names as its target. */
  targetProjectId: number;
  /** Target branch of the merge request. */
  targetBranch: string;
  /** Files of the newest version. */
  files: readonly WireFile[];
  /** Pipelines of the merge request, in the order of the server. */
  listed: readonly WirePipeline[];
  /** Pipelines that only a trigger job names. */
  started: readonly WirePipeline[];
  /** Jobs of every attempt, by pipeline. */
  readonly jobs: Map<number, readonly WireJob[]>;
  /** Trigger jobs of every attempt, by pipeline. */
  readonly triggers: Map<number, readonly WireTrigger[]>;
  /** Log answers by job. Any other job has an ordinary log. */
  readonly logs: Map<number, Answer>;
  /** Answers that replace the sound one, by resource. */
  readonly broken: Map<string, Answer>;
  /** Number of reads of each resource. */
  readonly arrivals: Map<string, number>;
  /** Changes that wait for their read. */
  readonly planned: Planned[];
  /** Whether the account lost its access to every project. */
  hidden: boolean;
  /** Whether the merge request names no compared commits. */
  hidesDiffRefs: boolean;
};

/** Name the target project by its encoded path, as GitLab addresses it. */
const targetPath = "acme%2Fwidgets";

/** Pair each form of a project in an address with its identifier. */
const projectForms: readonly (readonly [string, number])[] = [
  [targetPath, 201],
  ["201", 201],
  ["202", 202],
  ["555", 555],
];

/** List the pipeline identifiers that have routes. */
const pipelineIds = [999, 1000, 1001, 1002, 1003, 1004, 1005, 2001, 2002];

/** List the page numbers that have routes, which reaches beyond every limit that is tested. */
const pageNumbers = [1, 2, 3, 4, 5, 6];

/**
 * Number as many identifiers as asked, upwards from the first one.
 * @param first Lowest identifier.
 * @param length Number of identifiers.
 * @returns The identifiers in rising order.
 */
function idsFrom(first: number, length: number) {
  /** Count from the first identifier. */
  function idAt(_: unknown, index: number) {
    return first + index;
  }

  return Array.from(
    {
      length,
    },
    idAt,
  );
}

/**
 * List the job identifiers that have a log route: those of the sample, and two that order otherwise
 * as text than as numbers.
 */
const logIds = [999, 1001, ...idsFrom(5001, 40)];

/** List the page numbers of the files, which reach one beyond their limit. */
const filePageNumbers = idsFrom(1, 51);

/**
 * List further pipelines of the head, for the limits on the number of pipelines. The IDs cross a
 * number of digits, so an order as text would put 9999 before 10000 and leave another one unread.
 */
const crowdHeadIds = idsFrom(9991, 11);

/** List the pipelines that those further ones can start. */
const crowdChildIds = idsFrom(3101, 20);

/** Build the answer of a hidden or unknown resource. */
function notFound(): Answer {
  return {
    status: 404,
    headers: {},
    body: {
      message: "404 Not Found",
    },
  };
}

/** Build a refusal of an account that may see the project but not the resource. */
function forbidden(): Answer {
  return {
    status: 403,
    headers: {},
    body: {
      message: "403 Forbidden",
    },
  };
}

/** Build the answer of a host that asks for fewer requests. */
function throttled(): Answer {
  return {
    status: 429,
    headers: {
      "retry-after": "60",
    },
    body: {
      message: "429 Too Many Requests",
    },
  };
}

/** Build the answer of a host that fails. */
function serverError(): Answer {
  return {
    status: 500,
    headers: {},
    body: {
      message: "500 Internal Server Error",
    },
  };
}

/** Build the plain text of one log. */
function logAnswer(lines: readonly string[]): Answer {
  /** Put the time and the stream in front of a line, as GitLab does. */
  function stamped(line: string) {
    return `2026-12-31T10:49:03.542551Z 01O ${line}`;
  }

  return success(`${lines.map(stamped).join("\n")}\n`, {
    "content-type": "text/plain",
  });
}

/** Build one added file with one line. */
function addedFile(path: string): WireFile {
  return {
    old_path: path,
    new_path: path,
    a_mode: "0",
    b_mode: "100644",
    new_file: true,
    renamed_file: false,
    deleted_file: false,
    generated_file: false,
    collapsed: false,
    too_large: false,
    diff: "@@ -0,0 +1 @@\n+An ordinary change.\n",
  };
}

/** Build as many added files as asked, with a shared prefix. */
function addedFiles(prefix: string, length: number) {
  /** Name a file by its position. */
  function fileAt(_: unknown, index: number) {
    return addedFile(`${prefix}/${index + 1}.txt`);
  }

  return Array.from(
    {
      length,
    },
    fileAt,
  );
}

/** Build a successful pipeline of the merge request for the sample head. */
function pipeline(origin: string, id: number, changes: Partial<WirePipeline> = {}): WirePipeline {
  return {
    id,
    iid: id,
    project_id: 201,
    sha: commits.head,
    ref: "refs/merge-requests/7/head",
    status: "success",
    source: "merge_request_event",
    web_url: `${origin}/acme/widgets/-/pipelines/${id}`,
    ...changes,
  };
}

/** Build a successful pipeline that a trigger job of the same project started. */
function childPipeline(origin: string, id: number, changes: Partial<WirePipeline> = {}) {
  return pipeline(origin, id, {
    source: "parent_pipeline",
    ...changes,
  });
}

/** Build a successful pipeline of the merge request for the commit before the head. */
function olderPipeline(origin: string, id: number) {
  return pipeline(origin, id, {
    sha: commits.previousHead,
  });
}

/** Require the first pipeline that the world lists. */
function firstListed(world: World) {
  return present(world.listed[0], "pipeline");
}

/** Build a successful job of a pipeline. */
function job(
  holder: WirePipeline,
  id: number,
  name: string,
  changes: Partial<WireJob> = {},
): WireJob {
  return {
    id,
    name,
    stage: "test",
    status: "success",
    allow_failure: false,
    pipeline: {
      id: holder.id,
      project_id: holder.project_id,
      sha: holder.sha,
    },
    web_url: `${new URL(holder.web_url).origin}/acme/widgets/-/jobs/${id}`,
    ...changes,
  };
}

/** Build a failed job. */
function failedJob(holder: WirePipeline, id: number, name: string): WireJob {
  return job(holder, id, name, {
    status: "failed",
    failure_reason: "script_failure",
  });
}

/** Build a successful trigger job that started the given pipeline. */
function trigger(holder: WirePipeline, id: number, downstream: WirePipeline | null): WireTrigger {
  return {
    ...job(holder, id, "child"),
    downstream_pipeline: downstream,
  };
}

/** Build the sound world: two files, one green pipeline and its green child pipeline. */
function soundWorld(origin: string): World {
  const parent = pipeline(origin, 1001);

  const child = childPipeline(origin, 1002);

  return {
    origin,
    head: commits.head,
    targetTip: commits.targetTip,
    sourceProjectId: 201,
    versionId: 31,
    changesCount: null,
    hidesFileCount: false,
    versionCount: null,
    versionHead: null,
    changeNumber: 7,
    targetProjectId: 201,
    targetBranch: "main",
    files: [addedFile("notes/one.txt"), addedFile("notes/two.txt")],
    listed: [parent],
    started: [child],
    jobs: new Map([
      [1001, [job(parent, 5001, "required"), job(parent, 5002, "optional")]],
      [1002, [job(child, 5004, "nested")]],
    ]),
    triggers: new Map([[1001, [trigger(parent, 5003, child)]]]),
    logs: new Map(),
    broken: new Map(),
    arrivals: new Map(),
    planned: [],
    hidden: false,
    hidesDiffRefs: false,
  };
}

/** Change the world directly before the given read of a resource is answered. */
function changeBeforeRead(world: World, resource: string, arrival: number, change: () => void) {
  world.planned.push({
    resource,
    arrival,
    change,
  });
}

/** Change the world before the second look of the first attempt reads the resource. */
function beforeSecondLook(world: World, resource: string, change: () => void) {
  changeBeforeRead(world, resource, 2, change);
}

/** Change the world before the second look of the second attempt reads the resource. */
function beforeSecondLookOfRetry(world: World, resource: string, change: () => void) {
  changeBeforeRead(world, resource, 4, change);
}

/** Count the attempts of a collection, each of which reads the files once. */
function attemptsOf(world: World) {
  return world.arrivals.get("files page 1");
}

/** Count one read and apply the changes that wait for it. */
function arrive(world: World, resource: string) {
  const arrival = (world.arrivals.get(resource) ?? 0) + 1;

  world.arrivals.set(resource, arrival);

  /** Select the changes of this read. */
  function isDue(planned: Planned) {
    return planned.resource === resource && planned.arrival === arrival;
  }

  for (const { change } of world.planned.filter(isDue)) {
    change();
  }
}

/** Answer a resource from the present world. */
function replyTo(world: World, resource: string, sound: () => Answer) {
  /** Apply waiting changes first, so that the answer already shows them. */
  return function reply() {
    arrive(world, resource);

    if (world.hidden) {
      return notFound();
    }

    return world.broken.get(resource) ?? sound();
  };
}

/**
 * List every order of the parameters of a query, because the client chooses one.
 * @param parameters Parameters of the query, each with its value.
 * @returns One query string for each order, or the parameters themselves when there are fewer
 * than two.
 */
function queryOrders(parameters: readonly string[]): readonly string[] {
  if (parameters.length < 2) {
    return parameters;
  }

  /** Put one parameter first and order the others behind it. */
  function startingWith(first: string) {
    /** Compare with the parameter in front. */
    function isOther(parameter: string) {
      return parameter !== first;
    }

    /** Join the first parameter with one order of the others. */
    function behindFirst(rest: string) {
      return `${first}&${rest}`;
    }

    return queryOrders(parameters.filter(isOther)).map(behindFirst);
  }

  return parameters.flatMap(startingWith);
}

/** Register one address with every order of its query. */
function serveQuery(
  server: LoopbackServer,
  address: string,
  parameters: readonly string[],
  reply: () => Answer,
) {
  for (const query of queryOrders(parameters)) {
    server.answerWith(`${address}?${query}`, reply);
  }
}

/** Cut one page from a list and report the next page and the total, as GitLab does. */
function listPage(items: readonly unknown[], page: number, perPage: number): Answer {
  const end = page * perPage;

  const next = end < items.length ? String(page + 1) : "";

  return success(items.slice(end - perPage, end), {
    "x-next-page": next,
    "x-total": String(items.length),
  });
}

/** Report the count of files under its name, unless the world names none. */
function fileCountField(world: World, field: "changes_count" | "real_size") {
  const own = field === "real_size" ? world.versionCount : null;

  if (own !== null) {
    return {
      [field]: own,
    };
  }

  if (world.hidesFileCount) {
    return {};
  }

  return {
    [field]: world.changesCount ?? String(world.files.length),
  };
}

/** Name the compared commits of the merge request, unless the world hides them. */
function diffRefsOf({ head, hidesDiffRefs }: World) {
  if (hidesDiffRefs) {
    return null;
  }

  return {
    base_sha: commits.comparisonBase,
    head_sha: head,
    start_sha: commits.staleTip,
  };
}

/** Describe the merge request from the present world. */
function mergeRequest(world: World): Answer {
  return success({
    id: 9007,
    iid: world.changeNumber,
    project_id: 201,
    source_project_id: world.sourceProjectId,
    target_project_id: world.targetProjectId,
    state: "opened",
    sha: world.head,
    target_branch: world.targetBranch,
    source_branch: "topic",
    ...fileCountField(world, "changes_count"),
    diff_refs: diffRefsOf(world),
    updated_at: "2026-12-31T10:51:19.721Z",
    web_url: `${world.origin}/acme/widgets/-/merge_requests/7`,
  });
}

/** Describe the newest version of the merge request. */
function newestVersion(world: World): Answer {
  const version = {
    id: world.versionId,
    head_commit_sha: world.versionHead ?? world.head,
    base_commit_sha: commits.comparisonBase,
    start_commit_sha: commits.staleTip,
    state: "collected",
    ...fileCountField(world, "real_size"),
    created_at: "2026-12-31T10:52:12.709Z",
  };

  return listPage([version], 1, 1);
}

/** Describe one branch of the target at the present tip. */
function branchAnswer(world: World, name: string): Answer {
  return success({
    name,
    commit: {
      id: world.targetTip,
    },
  });
}

/** Serve the merge request, its newest version and both target branches. */
function serveCandidate(server: LoopbackServer, world: World) {
  const project = `/projects/${targetPath}`;

  /** Read the merge request. */
  function change() {
    return mergeRequest(world);
  }

  /** Read the newest version. */
  function version() {
    return newestVersion(world);
  }

  /** Read the tip of the target branch. */
  function branch() {
    return branchAnswer(world, "main");
  }

  /** Read the tip of the branch that a case can make the target. */
  function release() {
    return branchAnswer(world, "release");
  }

  /** Read the target project itself. */
  function repository() {
    return success({
      id: 201,
      path_with_namespace: "acme/widgets",
    });
  }

  server.answerWith(project, replyTo(world, "project", repository));

  server.answerWith(`${project}/merge_requests/7`, replyTo(world, "change", change));

  server.answerWith(`${project}/repository/branches/main`, replyTo(world, "branch", branch));

  server.answerWith(
    `${project}/repository/branches/release`,
    replyTo(world, "release branch", release),
  );

  serveQuery(
    server,
    `${project}/merge_requests/7/versions`,
    ["page=1", "per_page=1"],
    replyTo(world, "versions", version),
  );
}

/** Serve one page of the files. */
function serveFilePage(server: LoopbackServer, world: World, page: number) {
  /** Read the page of files. */
  function files() {
    return listPage(world.files, page, 20);
  }

  serveQuery(
    server,
    `/projects/${targetPath}/merge_requests/7/diffs`,
    [`page=${page}`, "per_page=20"],
    replyTo(world, `files page ${page}`, files),
  );
}

/** Serve one page of the pipeline list. */
function servePipelinePage(server: LoopbackServer, world: World, page: number) {
  /** Read the page of pipelines. */
  function pipelines() {
    return listPage(world.listed, page, 100);
  }

  serveQuery(
    server,
    `/projects/${targetPath}/merge_requests/7/pipelines`,
    [`page=${page}`, "per_page=100"],
    replyTo(world, `pipelines page ${page}`, pipelines),
  );
}

/** Find a pipeline that the project runs. */
function findPipelineRecord(world: World, project: number, id: number) {
  /** Compare the identifier and the project. */
  function isAsked(record: WirePipeline) {
    return record.id === id && record.project_id === project;
  }

  return [...world.listed, ...world.started].find(isAsked);
}

/** Keep the newest attempt of each name, as GitLab does unless retried jobs are asked for. */
function newestAttempts<T extends WireJob>(jobs: readonly T[]) {
  /** Detect a job without a later attempt. */
  function isNewest(candidate: T) {
    /** Detect a later attempt of the same name. */
    function replaces(other: T) {
      return other.name === candidate.name && other.id > candidate.id;
    }

    return !jobs.some(replaces);
  }

  return jobs.filter(isNewest);
}

/** Name the pipeline and page that one job list belongs to. */
type JobPage = {
  /** Form of the project in the address. */
  readonly form: string;
  /** Identifier of the project. */
  readonly project: number;
  /** Identifier of the pipeline. */
  readonly pipeline: number;
  /** Number of the page. */
  readonly page: number;
};

/** Serve one job list with and without the retried attempts. */
function serveJobList<T extends WireJob>(
  server: LoopbackServer,
  world: World,
  { form, project, pipeline: id, page }: JobPage,
  route: string,
  resource: string,
  jobs: Map<number, readonly T[]>,
) {
  const address = `/projects/${form}/pipelines/${id}/${route}`;

  /** Read one page of the chosen attempts. */
  function pageOf(select: (all: readonly T[]) => readonly T[]) {
    /** Answer from the present jobs of the pipeline. */
    return function read() {
      if (!findPipelineRecord(world, project, id)) {
        return notFound();
      }

      return listPage(select(jobs.get(id) ?? []), page, 100);
    };
  }

  /** Keep every attempt. */
  function everyAttempt(all: readonly T[]) {
    return all;
  }

  const key = `${resource} ${id} page ${page}`;

  serveQuery(
    server,
    address,
    ["include_retried=true", `page=${page}`, "per_page=100"],
    replyTo(world, key, pageOf(everyAttempt)),
  );

  serveQuery(
    server,
    address,
    [`page=${page}`, "per_page=100"],
    replyTo(world, key, pageOf(newestAttempts)),
  );
}

/** Serve one pipeline of one project with its jobs and trigger jobs. */
function servePipeline(
  server: LoopbackServer,
  world: World,
  form: string,
  project: number,
  pages: readonly number[] = pageNumbers,
) {
  /** Register the routes of one pipeline. */
  return function serve(id: number) {
    /** Read the pipeline itself. */
    function record() {
      const found = findPipelineRecord(world, project, id);

      return found ? success(found) : notFound();
    }

    server.answerWith(
      `/projects/${form}/pipelines/${id}`,
      replyTo(world, `pipeline ${id}`, record),
    );

    for (const page of pages) {
      const asked = {
        form,
        project,
        pipeline: id,
        page,
      };

      serveJobList(server, world, asked, "jobs", "jobs", world.jobs);

      serveJobList(server, world, asked, "trigger_jobs", "triggers", world.triggers);
    }
  };
}

/** Serve the logs of one project form. */
function serveLogs(server: LoopbackServer, world: World, form: string) {
  for (const id of logIds) {
    /** Read the log of the job. */
    function trace() {
      return world.logs.get(id) ?? logAnswer(["required check"]);
    }

    server.answerWith(`/projects/${form}/jobs/${id}/trace`, replyTo(world, `log ${id}`, trace));
  }
}

/** Serve the whole world on one server, whose own default answers it replaces. */
function serveWorld(server: LoopbackServer, world: World) {
  serveCandidate(server, world);

  for (const page of filePageNumbers) {
    serveFilePage(server, world, page);
  }

  for (const page of pageNumbers) {
    servePipelinePage(server, world, page);
  }

  for (const [form, project] of projectForms) {
    pipelineIds.forEach(servePipeline(server, world, form, project));

    serveLogs(server, world, form);
  }

  // Further pipelines exist in the target alone and never fill a second page.
  [...crowdHeadIds, ...crowdChildIds].forEach(servePipeline(server, world, targetPath, 201, [1]));
}

/** Start the servers and the sound world for one test. */
const openSetting = Effect.fn(function* () {
  const servers = yield* repositoryServers();

  const world = soundWorld(servers.second.origin);

  serveWorld(servers.second, world);

  return {
    servers,
    world,
    host: servers.host(),
  };
});

/** Hold the servers, the world and the host of one test. */
type Setting = Effect.Success<ReturnType<typeof openSetting>>;

/** Turn a scenario into a test body with fresh servers that close when it ends. */
function onWorld<E>(scenario: (setting: Setting) => Effect.Effect<void, E>) {
  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(openSetting(), scenario));
  };
}

/**
 * Require a value that the arrangement or the record must contain.
 * @param value Value that can be missing.
 * @param what Name of the value for the failure message.
 * @returns The value. A missing one throws.
 */
function present<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw Error(`Missing ${what}`);
  }

  return value;
}

/** Read the configured GitLab installation. */
function gitlabInstance(host: RepositoryHost): RepositoryInstance {
  return present(host.directory.instances.get(secondSite.instance), "installation");
}

/** Grant one actor the read of the GitLab repository and ask for its merge request. */
function lookup(): RepositoryLookup {
  const context = {
    actorId: "ACTOR-owner",
    projectId: "PROJECT-a",
    stageId: "STAGE-review",
    environment: "preview",
  };

  return {
    actorId: context.actorId,
    projectId: context.projectId,
    stage: context.stageId,
    facts: Effect.succeed({
      ...context,
      resource: {
        projectId: context.projectId,
        target: secondSite.alias,
      },
      action: "repository.read",
      lineage: [
        {
          ...context,
          target: secondSite.alias,
          role: "reviewer",
        },
      ],
      tools: ["repository.read"],
    }),
    reference: {
      kind: "alias",
      alias: secondSite.alias,
      change: 7,
    },
    required: [],
    optional: [],
  };
}

/** Run the collector and return the record. */
function collect({ host }: Setting, options?: PipelineOptions) {
  const reader = gitlabPipelines(gitlabInstance(host));

  /** Take the record without the binding. */
  function recordOf(reading: Effect.Success<ReturnType<typeof inspectPipelines>>) {
    return reading.value;
  }

  return inspectPipelines(host, reader, lookup(), options).pipe(Effect.map(recordOf));
}

/** Require the job of the first pipeline that started for the merge request. */
const requiredJob: RequiredCheck = {
  kind: "job",
  name: "required",
  source: "merge_request_event",
};

/** Require the job of the child pipeline behind the trigger job. */
const nestedJob: RequiredCheck = {
  kind: "job",
  name: "nested",
  source: "merge_request_event",
  through: [
    {
      job: "child",
    },
  ],
};

/** Judge one required job for the head. */
function verdict(record: ChangeInspection, check: RequiredCheck = requiredJob): GateResult {
  return judgeChange(record, {
    candidate: {
      kind: "head",
    },
    checks: [check],
  });
}

/** Reduce a judgement to its status and the codes of its findings. */
function outcome({ status, reasons }: GateResult) {
  /** Take the code. */
  function codeOf({ code }: GateResult["reasons"][number]) {
    return code;
  }

  return {
    passed: status === "passed",
    codes: reasons.map(codeOf),
  };
}

/** Describe the outcome of a passed candidate. */
const passed = {
  passed: true,
  codes: [],
};

/** Describe the outcome of a candidate with one finding. */
function stopped(code: GateReason["code"]) {
  return {
    passed: false,
    codes: [code],
  };
}

/** Read the identifier of an item. */
function idOf({ citation }: Pick<PipelineJob, "citation">) {
  return citation.id;
}

/** List the identifiers of a part in a stable order. */
function idsOf(items: readonly Pick<PipelineJob, "citation">[] | undefined) {
  return items?.map(idOf).toSorted();
}

/** Find one pipeline of the record. */
function pipelineOf(record: ChangeInspection, id: string): Pipeline {
  /** Compare the identifier. */
  function isAsked({ citation }: Pipeline) {
    return citation.id === id;
  }

  return present(record.pipelines?.items.find(isAsked), `pipeline ${id}`);
}

/** Find one job of one pipeline of the record. */
function jobOf(record: ChangeInspection, pipelineId: string, id: string): PipelineJob {
  /** Compare the identifier. */
  function isAsked({ citation }: PipelineJob) {
    return citation.id === id;
  }

  return present(pipelineOf(record, pipelineId).jobs.items.find(isAsked), `job ${id}`);
}

/** Reduce any part to its coverage, its reason and the number of its items. */
function extentOf(
  section:
    /** A part of the record. */
    | {
        /** How much was read. */
        readonly coverage: string;
        /** Why something is missing. */
        readonly reason?: string;
        /** Items that were read. */
        readonly items: readonly unknown[];
      }
    /** The record lacks the part. */
    | undefined,
) {
  return section && [section.coverage, section.reason, section.items.length];
}

/** Read one part of the record that a fault concerns. */
type ReadPart = (record: ChangeInspection) => ReturnType<typeof extentOf>;

/** Read the changed files. */
function filesPart(record: ChangeInspection) {
  return extentOf(record.files);
}

/** Read the list of pipelines. */
function pipelinesPart(record: ChangeInspection) {
  return extentOf(record.pipelines);
}

/** Read the jobs of the first pipeline. */
function jobsPart(record: ChangeInspection) {
  return extentOf(pipelineOf(record, "1001").jobs);
}

/** Read the trigger jobs of the first pipeline. */
function triggersPart(record: ChangeInspection) {
  return extentOf(pipelineOf(record, "1001").triggers);
}

/** Read whether a later attempt replaced a job. */
function supersededOf({ superseded }: Pick<PipelineJob, "superseded">) {
  return superseded;
}

/** Pair a job with its mark of a later attempt. */
function idAndMarkOf({ citation, superseded }: Pick<PipelineJob, "citation" | "superseded">) {
  return [citation.id, superseded];
}

/** Require the candidate of the sound world with its files and pipelines read completely. */
function expectSoundCandidate(record: ChangeInspection) {
  expect(S.is(ChangeInspection)(record)).toBe(true);

  expect(record.candidate).toEqual({
    targetRepositoryId: "201",
    sourceRepositoryId: "201",
    head: commits.head,
    targetBranch: "main",
    targetTip: commits.targetTip,
    comparisonBase: commits.comparisonBase,
    mergeSha: null,
  });

  expect(extentOf(record.files)).toEqual(["complete", undefined, 2]);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 2]);
}

/** Require that the record claims nothing about the parts that this collector does not read. */
function expectNothingClaimed(record: ChangeInspection) {
  for (const part of [record.checks, record.statuses, record.runs, record.jobs]) {
    expect(extentOf(part)).toEqual(["unavailable", undefined, 0]);
  }

  for (const part of [record.reviews, record.threads, record.comments]) {
    expect(part).toBeUndefined();
  }

  expect(record.workflows).toBeUndefined();

  expect(record.origin).toBeUndefined();
}

/** Require the first pipeline of the sound world with its source. */
function expectFirstPipeline(record: ChangeInspection, origin: string) {
  const parent = pipelineOf(record, "1001");

  expect(parent).toMatchObject({
    kind: "mergeRequest",
    status: "completed",
    conclusion: "success",
    projectId: "201",
    sha: commits.head,
    link: `${origin}/acme/widgets/-/pipelines/1001`,
  });

  expect(parent.citation).toMatchObject({
    instance: secondSite.instance,
    repositoryId: "201",
    kind: "pipeline",
    revision: commits.head,
  });
}

/** Require the jobs of the first pipeline and the child behind its trigger job. */
function expectFirstJobs(record: ChangeInspection, origin: string) {
  const parent = pipelineOf(record, "1001");

  expect(extentOf(parent.jobs)).toEqual(["complete", undefined, 2]);

  expect(jobOf(record, "1001", "5001")).toMatchObject({
    name: "required",
    superseded: false,
    link: `${origin}/acme/widgets/-/jobs/5001`,
    citation: {
      kind: "job",
      repositoryId: "201",
    },
  });

  expect(parent.triggers.items).toMatchObject([
    {
      name: "child",
      citation: {
        kind: "triggerJob",
      },
      downstream: {
        projectId: "201",
        pipelineId: "1002",
        sha: commits.head,
      },
    },
  ]);

  expect(pipelineOf(record, "1002").kind).toBe("downstream");
}

/** Require that the second server got only GET requests with its token, and the first one none. */
function expectReadOnlyRequests(
  servers: Setting["servers"],
  { id }: Pick<RepositoryInstance, "id">,
) {
  for (const request of servers.second.requests()) {
    expect(request).toMatchObject({
      method: "GET",
      privateToken: syntheticToken(id),
    });
  }

  expect(servers.first.requests()).toEqual([]);
}

/** Collect the sound world and check everything that later cases take as given. */
const acceptsSoundWorld = Effect.fn(function* (setting: Setting) {
  const { servers, world, host } = setting;

  const record = yield* collect(setting);

  expectSoundCandidate(record);

  expectNothingClaimed(record);

  expectFirstPipeline(record, world.origin);

  expectFirstJobs(record, world.origin);

  expect(outcome(verdict(record))).toEqual(passed);

  expect(outcome(verdict(record, nestedJob))).toEqual(passed);

  expectReadOnlyRequests(servers, gitlabInstance(host));
});

it.effect("records a sound merge request that the gate accepts", onWorld(acceptsSoundWorld));

/** Read the path of a changed file. */
function pathOf({
  path,
}: {
  /** Path after the change. */
  readonly path: string;
}) {
  return path;
}

/** Name the paths of a list of added files. */
function sortedNewPaths(files: readonly WireFile[]) {
  /** Read the new path. */
  function newPath({ new_path }: WireFile) {
    return new_path;
  }

  return files.map(newPath).toSorted();
}

/** Find one file of the changed files. */
function fileOf({ files }: ChangeInspection, asked: string) {
  /** Compare the path. */
  function isAsked({
    path,
  }: {
    /** Path after the change. */
    readonly path: string;
  }) {
    return path === asked;
  }

  return present(files?.items.find(isAsked), `file ${asked}`);
}

/** Require the counts and earlier paths of an added, a collapsed and a renamed file. */
function expectFileDetails(record: ChangeInspection, collapsed: WireFile, renamed: WireFile) {
  expect(fileOf(record, "notes/1.txt")).toMatchObject({
    additions: 1,
    deletions: 0,
    previousPath: null,
    citation: {
      instance: secondSite.instance,
      repositoryId: "201",
      kind: "file",
    },
  });

  expect(fileOf(record, collapsed.new_path).additions).toBeUndefined();

  expect(fileOf(record, collapsed.new_path).deletions).toBeUndefined();

  expect(fileOf(record, renamed.new_path)).toMatchObject({
    previousPath: "notes/before.txt",
  });
}

/** Keep every file of both pages with its counts and earlier path. */
const readsEveryFilePage = Effect.fn(function* (setting: Setting) {
  const collapsed: WireFile = {
    ...addedFile("notes/collapsed.txt"),
    collapsed: true,
    diff: "",
  };

  const renamed: WireFile = {
    ...addedFile("notes/after.txt"),
    old_path: "notes/before.txt",
    new_file: false,
    renamed_file: true,
    diff: "",
  };

  setting.world.files = [...addedFiles("notes", 20), collapsed, renamed];

  const record = yield* collect(setting);

  const files = present(record.files, "files");

  expect(extentOf(files)).toEqual(["complete", undefined, 22]);

  expect(files.items.map(pathOf).toSorted()).toEqual(sortedNewPaths(setting.world.files));

  expectFileDetails(record, collapsed, renamed);
});

it.effect("reads every page of files with counts and renames", onWorld(readsEveryFilePage));

/** Describe the counts of the two answers about two files and what follows for the list. */
type FileCounts = {
  /** Title of the test. */
  readonly title: string;
  /** Counts that differ from the sound world. */
  readonly counts: Partial<Pick<World, "changesCount" | "hidesFileCount" | "versionCount">>;
  /** Expected extent of the files. */
  readonly expected: ReturnType<typeof extentOf>;
  /** Expected judgement. */
  readonly judgement: ReturnType<typeof outcome>;
};

/** List counts that confirm, contradict or cut the two listed files. */
const fileCounts: readonly FileCounts[] = [
  {
    title: "marks files as truncated when the host cut the change",
    counts: {
      changesCount: "1000+",
    },
    expected: ["truncated", "limit", 2],
    judgement: stopped("incompleteCoverage"),
  },
  {
    title: "marks files as truncated for a plus sign behind the number of listed files",
    counts: {
      changesCount: "2+",
    },
    expected: ["truncated", "limit", 2],
    judgement: stopped("incompleteCoverage"),
  },
  {
    title: "marks files as truncated when the merge request counts more than are listed",
    counts: {
      changesCount: "3",
    },
    expected: ["truncated", "count", 2],
    judgement: stopped("incompleteCoverage"),
  },
  {
    title: "takes the count of the version when the merge request names none",
    counts: {
      hidesFileCount: true,
      versionCount: "2",
    },
    expected: ["complete", undefined, 2],
    judgement: passed,
  },
  {
    title: "marks files that the count of the version alone contradicts",
    counts: {
      hidesFileCount: true,
      versionCount: "3",
    },
    expected: ["truncated", "count", 2],
    judgement: stopped("incompleteCoverage"),
  },
  {
    title: "marks files as truncated when the version alone says that the list was cut",
    counts: {
      changesCount: "2",
      versionCount: "2+",
    },
    expected: ["truncated", "limit", 2],
    judgement: stopped("incompleteCoverage"),
  },
];

/** Build the scenario of one pair of counts. */
function comparesFileCounts({ counts, expected, judgement }: FileCounts) {
  /** Set the counts and judge the record. */
  return Effect.fn(function* counted(setting: Setting) {
    Object.assign(setting.world, counts);

    const record = yield* collect(setting);

    expect(extentOf(record.files)).toEqual(expected);

    expect(outcome(verdict(record))).toEqual(judgement);
  });
}

for (const row of fileCounts) {
  it.effect(row.title, onWorld(comparesFileCounts(row)));
}

/** Keep the files of a change without a count and do not call the list complete. */
const doubtsUncountedFiles = Effect.fn(function* (setting: Setting) {
  const counted = yield* collect(setting);

  setting.world.hidesFileCount = true;

  const record = yield* collect(setting);

  expect(extentOf(counted.files)).toEqual(["complete", undefined, 2]);

  expect(extentOf(record.files)).toEqual(["truncated", undefined, 2]);

  // An unlisted file could be the one that defines the pipeline.
  expect(outcome(verdict(record))).toEqual(stopped("incompleteCoverage"));
});

it.effect("does not call files without a count complete", onWorld(doubtsUncountedFiles));

/** Report a project without pipelines as a complete empty list. */
const reportsEmptyList = Effect.fn(function* (setting: Setting) {
  setting.world.listed = [];

  const record = yield* collect(setting);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 0]);

  expect(outcome(verdict(record))).toEqual(stopped("missing"));
});

it.effect("reports an empty pipeline list as complete and missing", onWorld(reportsEmptyList));

/** Refuse the whole call for a project that the account cannot see. */
const refusesHiddenProject = Effect.fn(function* (setting: Setting) {
  setting.world.hidden = true;

  const observed = yield* Effect.result(collect(setting));

  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "Refused",
    },
  });
});

it.effect("refuses an inaccessible project instead of reporting it", onWorld(refusesHiddenProject));

/** Report a failed pipeline as a failure, unlike an empty list or a hidden project. */
const reportsFailedPipeline = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const failed = pipeline(world.origin, 1001, {
    status: "failed",
  });

  world.listed = [failed];

  world.jobs.set(1001, [failedJob(failed, 5001, "required")]);

  world.triggers.set(1001, []);

  const record = yield* collect(setting);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 1]);

  expect(pipelineOf(record, "1001").conclusion).toBe("failure");

  expect(outcome(verdict(record))).toEqual(stopped("failed"));
});

it.effect("reports a failed pipeline as a failed gate", onWorld(reportsFailedPipeline));

/** Name one refused list and the requirement that needs it. */
type RefusedList = {
  /** Title of the test. */
  readonly title: string;
  /** Resource that the host refuses. */
  readonly resource: string;
  /** Requirement that depends on the list. */
  readonly check: RequiredCheck;
  /** Read the part of the record that the refusal concerns. */
  readonly refused: ReadPart;
};

/** List the three lists that the host can refuse. */
const refusedLists: readonly RefusedList[] = [
  {
    title: "marks a refused pipeline list as forbidden, never as empty",
    resource: "pipelines page 1",
    check: requiredJob,
    refused: pipelinesPart,
  },
  {
    title: "marks a refused job list as forbidden, never as empty",
    resource: "jobs 1001 page 1",
    check: requiredJob,
    refused: jobsPart,
  },
  {
    title: "marks a refused trigger job list as forbidden, never as empty",
    resource: "triggers 1001 page 1",
    check: nestedJob,
    refused: triggersPart,
  },
];

/** Build the scenario of one refused list. */
function keepsRefusal({ resource, check, refused }: RefusedList) {
  /** Refuse the list and judge the record. */
  return Effect.fn(function* refuse(setting: Setting) {
    setting.world.broken.set(resource, forbidden());

    const record = yield* collect(setting);

    expect(refused(record)).toEqual(["forbidden", "refused", 0]);

    expect(outcome(verdict(record, check))).toEqual(stopped("incompleteCoverage"));
  });
}

for (const row of refusedLists) {
  it.effect(row.title, onWorld(keepsRefusal(row)));
}

/** Let the required job of the sound world fail. */
function failRequiredJob(world: World) {
  const parent = firstListed(world);

  world.jobs.set(1001, [failedJob(parent, 5001, "required")]);
}

/** Quote the log of a failed job without the credentials in it. */
const quotesRedactedLog = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  failRequiredJob(world);

  world.logs.set(
    5001,
    logAnswer([
      "The required check reports one broken expectation.",
      // Joined from parts, so that no scanner takes this source for a credential.
      ["export API_TOKEN", logSecretMarker].join("="),
      "ERROR: Job failed: exit code 1",
    ]),
  );

  const record = yield* collect(setting);

  const excerpt = present(jobOf(record, "1001", "5001").excerpt, "excerpt");

  expect(excerpt.coverage).toBe("complete");

  expect(excerpt.text).toContain("one broken expectation");

  expect(JSON.stringify(record)).not.toContain(logSecretMarker);
});

it.effect("quotes the log of a failed job without its secret", onWorld(quotesRedactedLog));

/** Describe an answer about a log that holds no text. */
type TextlessLog = {
  /** Title of the test. */
  readonly title: string;
  /** Build the answer. */
  readonly answer: () => Answer;
  /** Expected coverage, reason and text of the excerpt. */
  readonly expected: readonly [string, string | undefined, string];
};

/** Build the answer of a log without any text. */
function emptyLog(): Answer {
  return success("", {
    "content-type": "text/plain",
  });
}

/** List a hidden log, a refused one and an empty one. */
const textlessLogs: readonly TextlessLog[] = [
  {
    title: "reports a log that the host hides as refused, not as empty",
    answer: notFound,
    expected: ["forbidden", "refused", ""],
  },
  {
    title: "reports a log that the account may not read as refused, not as empty",
    answer: forbidden,
    expected: ["forbidden", "refused", ""],
  },
  {
    title: "reports an empty log as read completely, not as refused",
    answer: emptyLog,
    expected: ["complete", undefined, ""],
  },
];

/** Build the scenario of one log without text. */
function marksTextlessLog({ answer, expected }: TextlessLog) {
  /** Read the excerpt of the failed job. */
  return Effect.fn(function* textless(setting: Setting) {
    failRequiredJob(setting.world);

    setting.world.logs.set(5001, answer());

    const record = yield* collect(setting);

    const excerpt = present(jobOf(record, "1001", "5001").excerpt, "excerpt");

    expect([excerpt.coverage, excerpt.reason, excerpt.text]).toEqual(expected);
  });
}

for (const row of textlessLogs) {
  it.effect(row.title, onWorld(marksTextlessLog(row)));
}

/** Name a line so that a quoted line can be found again. */
function numberedLine(number: number) {
  return `row ${String(number).padStart(3, "0")}`;
}

/** Build numbered lines, upwards from the first one. */
function numberedLines(first: number, length: number) {
  return idsFrom(first, length).map(numberedLine);
}

/** Build a numbered line of 900 characters. */
function longLine(number: number) {
  return `${numberedLine(number)} ${"ab ".repeat(297)}z`;
}

/** Find the numbered lines and the marked error of an excerpt, in their order. */
function quotedMarks(text: string) {
  return text.match(/row [0-9]{3}|ERROR: Job failed/gu);
}

/** Detect a line with content. */
function isFilled(line: string) {
  return line !== "";
}

/** Require the last line with content of an excerpt. */
function lastQuotedLine(text: string) {
  return present(text.split("\n").filter(isFilled).at(-1), "quoted line");
}

/** Describe a long log and what its excerpt keeps. */
type ExcerptLimit = {
  /** Title of the test. */
  readonly title: string;
  /** Build the lines of the log. */
  readonly lines: () => readonly string[];
  /** Expected coverage and reason of the excerpt. */
  readonly expected: readonly [string, string | undefined];
  /** Require the quoted text. */
  readonly check: (text: string) => void;
};

/** List the limits of lines, of the marked error, of bytes and of searched bytes. */
const excerptLimits: readonly ExcerptLimit[] = [
  {
    title: "quotes the last 200 lines of a log without a marked error",
    /** Build 260 numbered lines. */
    lines: function unmarked() {
      return numberedLines(1, 260);
    },
    expected: ["complete", undefined],
    /** Require the newest 200 lines. */
    check: function lastLines(text) {
      expect(quotedMarks(text)).toEqual(numberedLines(61, 200));
    },
  },
  {
    title: "quotes twenty lines before the marked error and five behind it",
    /** Put the marked error before the last ten lines. */
    lines: function marked() {
      return [
        ...numberedLines(1, 260),
        "ERROR: Job failed: exit code 1",
        ...numberedLines(261, 10),
      ];
    },
    expected: ["complete", undefined],
    /** Require the lines around the error. */
    check: function aroundError(text) {
      expect(quotedMarks(text)).toEqual([
        ...numberedLines(241, 20),
        "ERROR: Job failed",
        ...numberedLines(261, 5),
      ]);
    },
  },
  {
    title: "quotes no more than 16 KiB of long lines",
    /** Build 40 long lines. */
    lines: function long() {
      return idsFrom(1, 40).map(longLine);
    },
    expected: ["complete", undefined],
    /** Require as many of the newest lines as fit. */
    check: function filledBytes(text) {
      const size = Buffer.byteLength(text);

      const last = lastQuotedLine(text);

      expect(text).toContain(numberedLine(40));

      expect(size).toBeLessThanOrEqual(16 * 1024);

      expect(size + Buffer.byteLength(last) + 1).toBeGreaterThan(16 * 1024);
    },
  },
  {
    title: "marks the excerpt of a log beyond 10 MiB as truncated",
    /** Build more than 10 MiB of lines. */
    lines: function huge() {
      const line = "ab ".repeat(333);

      /** Repeat the same line. */
      function lineAt() {
        return line;
      }

      return Array.from(
        {
          length: 11_000,
        },
        lineAt,
      );
    },
    expected: ["truncated", "limit"],
    /** Require an excerpt that is still small. */
    check: function smallText(text) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
    },
  },
];

/** Build the scenario of one long log. */
function limitsExcerpt({ lines, expected, check }: ExcerptLimit) {
  /** Quote the long log of the failed job. */
  return Effect.fn(function* longLog(setting: Setting) {
    failRequiredJob(setting.world);

    setting.world.logs.set(5001, logAnswer(lines()));

    const record = yield* collect(setting);

    const excerpt = present(jobOf(record, "1001", "5001").excerpt, "excerpt");

    expect([excerpt.coverage, excerpt.reason]).toEqual(expected);

    check(excerpt.text);
  });
}

for (const row of excerptLimits) {
  it.effect(row.title, onWorld(limitsExcerpt(row)));
}

/** Refuse a redirected log without sending anything to its address. */
const keepsLogOnHost = Effect.fn(function* (setting: Setting) {
  const { world, servers } = setting;

  failRequiredJob(world);

  world.logs.set(5001, redirect(`${servers.unapproved.origin}/stored-log`));

  const record = yield* collect(setting);

  const excerpt = present(jobOf(record, "1001", "5001").excerpt, "excerpt");

  expect(excerpt.coverage).not.toBe("complete");

  expect(servers.unapproved.requests()).toEqual([]);
});

it.effect("follows no redirect of a log to another address", onWorld(keepsLogOnHost));

/** Describe two attempts of the required job and their effect. */
type Retry = {
  /** Title of the test. */
  readonly title: string;
  /** State of the earlier attempt. */
  readonly earlier: string;
  /** State of the later attempt. */
  readonly later: string;
  /** Whether the server lists the later attempt first. */
  readonly newestFirst: boolean;
  /** Optionally the identifiers of the earlier and the later attempt. */
  readonly ids?: readonly [number, number];
  /** Expected judgement. */
  readonly expected: ReturnType<typeof outcome>;
};

/** List both results in both orders of the server. */
const retries: readonly Retry[] = [
  {
    title: "fails a retry that follows a success, listed oldest first",
    earlier: "success",
    later: "failed",
    newestFirst: false,
    expected: stopped("failed"),
  },
  {
    title: "fails a retry that follows a success, listed newest first",
    earlier: "success",
    later: "failed",
    newestFirst: true,
    expected: stopped("failed"),
  },
  {
    title: "passes a retry that follows a failure, listed oldest first",
    earlier: "failed",
    later: "success",
    newestFirst: false,
    expected: passed,
  },
  {
    title: "passes a retry that follows a failure, listed newest first",
    earlier: "failed",
    later: "success",
    newestFirst: true,
    expected: passed,
  },
  {
    title: "fails attempt 1001 that follows a success of attempt 999",
    earlier: "success",
    later: "failed",
    newestFirst: false,
    ids: [999, 1001],
    expected: stopped("failed"),
  },
  {
    title: "passes attempt 1001 that follows a failure of attempt 999",
    earlier: "failed",
    later: "success",
    newestFirst: true,
    ids: [999, 1001],
    expected: passed,
  },
];

/** Put the attempts, the earlier one first, into the order of the server. */
function inServerOrder(attempts: readonly WireJob[], newestFirst: boolean) {
  return newestFirst ? attempts.toReversed() : attempts;
}

/** Build the scenario of one retried job. */
function keepsBothAttempts({ earlier, later, newestFirst, ids = [5001, 5006], expected }: Retry) {
  /** List both attempts and judge the later one. */
  return Effect.fn(function* retry(setting: Setting) {
    const { world } = setting;

    const parent = firstListed(world);

    const [earlierId, laterId] = ids;

    const attempts = [
      job(parent, earlierId, "required", {
        status: earlier,
      }),
      job(parent, laterId, "required", {
        status: later,
      }),
    ];

    world.jobs.set(1001, inServerOrder(attempts, newestFirst));

    const record = yield* collect(setting);

    expect(idsOf(pipelineOf(record, "1001").jobs.items)).toEqual(ids.map(String).toSorted());

    expect(jobOf(record, "1001", String(earlierId)).superseded).toBe(true);

    expect(jobOf(record, "1001", String(laterId)).superseded).toBe(false);

    expect(outcome(verdict(record))).toEqual(expected);
  });
}

for (const row of retries) {
  it.effect(row.title, onWorld(keepsBothAttempts(row)));
}

/** Describe what a push left behind an older green pipeline. */
type Push = {
  /** Title of the test. */
  readonly title: string;
  /** Whether the new commit got a pipeline, whose jobs were skipped. */
  readonly hasSkippedPipeline: boolean;
  /** Expected judgement. */
  readonly expected: ReturnType<typeof outcome>;
};

/** List the pushes with and without a pipeline for the new commit. */
const pushes: readonly Push[] = [
  {
    title: "does not pass a green pipeline of an older commit",
    hasSkippedPipeline: false,
    expected: stopped("wrongRevision"),
  },
  {
    title: "reports the skipped pipeline of the new commit, not the older success",
    hasSkippedPipeline: true,
    expected: stopped("notSucceeded"),
  },
];

/** Build the scenario of one push after a green pipeline. */
function ignoresOlderSuccess({ hasSkippedPipeline, expected }: Push) {
  /** Judge the head after the push. */
  return Effect.fn(function* judgeAfterPush(setting: Setting) {
    const { world } = setting;

    const older = olderPipeline(world.origin, 1000);

    const current = pipeline(world.origin, 1001, {
      status: "skipped",
    });

    world.listed = hasSkippedPipeline ? [current, older] : [older];

    world.jobs.set(1000, [job(older, 5007, "required")]);

    world.jobs.set(1001, [
      job(current, 5001, "required", {
        status: "skipped",
      }),
    ]);

    world.triggers.set(1001, []);

    const record = yield* collect(setting);

    expect(outcome(verdict(record))).toEqual(expected);
  });
}

for (const row of pushes) {
  it.effect(row.title, onWorld(ignoresOlderSuccess(row)));
}

/** Describe the results of two merge request pipelines beside a newer branch pipeline. */
type Ranking = {
  /** Title of the test. */
  readonly title: string;
  /** Result of the job in the pipeline 999. */
  readonly lower: string;
  /** Result of the job in the pipeline 1001. */
  readonly higher: string;
  /** Result of the job in the branch pipeline 1003. */
  readonly branch: string;
  /** Expected judgement. */
  readonly expected: ReturnType<typeof outcome>;
};

/** List rankings in which an order as text or by identifier alone would answer wrongly. */
const rankings: readonly Ranking[] = [
  {
    title: "counts pipeline 1001 over 999 and ignores a failed branch pipeline",
    lower: "failed",
    higher: "success",
    branch: "failed",
    expected: passed,
  },
  {
    title: "fails pipeline 1001 despite successes of 999 and of the branch",
    lower: "success",
    higher: "failed",
    branch: "success",
    expected: stopped("failed"),
  },
];

/** Build the scenario of one unsorted pipeline list. */
function ranksBySourceAndNumber({ lower, higher, branch, expected }: Ranking) {
  /** Judge the newest pipeline of the merge request. */
  return Effect.fn(function* rank(setting: Setting) {
    const { world } = setting;

    const old = pipeline(world.origin, 999);

    const newest = pipeline(world.origin, 1001);

    const pushed = pipeline(world.origin, 1003, {
      source: "push",
      ref: "topic",
    });

    world.listed = [old, newest, pushed];

    world.triggers.set(1001, []);

    world.jobs.set(999, [
      job(old, 5007, "required", {
        status: lower,
      }),
    ]);

    world.jobs.set(1001, [
      job(newest, 5001, "required", {
        status: higher,
      }),
    ]);

    world.jobs.set(1003, [
      job(pushed, 5008, "required", {
        status: branch,
      }),
    ]);

    const record = yield* collect(setting);

    expect(pipelineOf(record, "1001").kind).toBe("mergeRequest");

    expect(pipelineOf(record, "1003").kind).toBe("branch");

    expect(outcome(verdict(record))).toEqual(expected);
  });
}

for (const row of rankings) {
  it.effect(row.title, onWorld(ranksBySourceAndNumber(row)));
}

/** Describe a child pipeline that cannot prove the required job. */
type Unproven = {
  /** Title of the test. */
  readonly title: string;
  /** Change the sound world. */
  readonly arrange: (world: World) => void;
  /** Requirement behind the trigger job. */
  readonly check: RequiredCheck;
  /** Expected finding. */
  readonly code: GateReason["code"];
};

/** Point the trigger job of the sound world at another pipeline or none. */
function pointTrigger(world: World, downstream: WirePipeline | null) {
  const parent = firstListed(world);

  world.triggers.set(1001, [trigger(parent, 5003, downstream)]);
}

/** List the ways in which a child pipeline proves nothing. */
const unprovenChildren: readonly Unproven[] = [
  {
    title: "reports a required job that the child pipeline lacks",
    /** Keep the sound child, which has no job of this name. */
    arrange: function keepChild() {},
    check: {
      ...nestedJob,
      name: "required",
    },
    code: "missing",
  },
  {
    title: "reports a successful trigger job that started no pipeline",
    /** Remove the started pipeline. */
    arrange: function startNothing(world) {
      world.started = [];

      pointTrigger(world, null);
    },
    check: nestedJob,
    code: "missing",
  },
  {
    title: "reports a child pipeline that ran for another commit",
    /** Run the child for another commit. */
    arrange: function runElsewhere(world) {
      const child = childPipeline(world.origin, 1002, {
        sha: commits.movedHead,
      });

      world.started = [child];

      world.jobs.set(1002, [job(child, 5004, "nested")]);

      pointTrigger(world, child);
    },
    check: nestedJob,
    code: "wrongRevision",
  },
];

/** Build the scenario of one unproven child. */
function rejectsChild({ arrange, check, code }: Unproven) {
  /** Judge the child pipeline. */
  return Effect.fn(function* child(setting: Setting) {
    arrange(setting.world);

    const record = yield* collect(setting);

    expect(outcome(verdict(record, check))).toEqual(stopped(code));
  });
}

for (const row of unprovenChildren) {
  it.effect(row.title, onWorld(rejectsChild(row)));
}

/** Move the child pipeline of the sound world into an unrelated project. */
function moveChildAway(world: World) {
  const child = pipeline(world.origin, 2001, {
    project_id: 555,
    sha: commits.previousHead,
    source: "pipeline",
  });

  world.started = [child];

  world.jobs.set(2001, [job(child, 5009, "nested")]);

  pointTrigger(world, child);
}

/** Require the job of the child in the unrelated project. */
const foreignJob: RequiredCheck = {
  ...nestedJob,
  through: [
    {
      job: "child",
      projectId: "555",
    },
  ],
};

/** Detect a request below the unrelated project. */
function asksForeignProject({
  path,
}: {
  /** Address of the request with its query. */
  readonly path: string;
}) {
  return path.includes("/projects/555");
}

/** Ask an unrelated project nothing and keep the link to its pipeline. */
const leavesForeignProject = Effect.fn(function* (setting: Setting) {
  moveChildAway(setting.world);

  const record = yield* collect(setting);

  expect(setting.servers.second.requests().filter(asksForeignProject)).toEqual([]);

  expect(pipelineOf(record, "1001").triggers.items).toMatchObject([
    {
      downstream: {
        projectId: "555",
        pipelineId: "2001",
      },
    },
  ]);

  expect(outcome(verdict(record, foreignJob))).toEqual(stopped("incompleteCoverage"));
});

it.effect("asks nothing of a project that nobody named", onWorld(leavesForeignProject));

/** Read the pipeline of a project that the caller named. */
const readsNamedProject = Effect.fn(function* (setting: Setting) {
  moveChildAway(setting.world);

  const record = yield* collect(setting, {
    projects: ["555"],
  });

  expect(pipelineOf(record, "2001")).toMatchObject({
    projectId: "555",
    kind: "downstream",
    citation: {
      repositoryId: "555",
    },
  });

  expect(jobOf(record, "2001", "5009").citation.repositoryId).toBe("555");

  expect(verdict(record, foreignJob)).toMatchObject({
    status: "passed",
    caveats: ["testedCommitUnknown", "workflowUnverified"],
  });
});

it.effect("reads the downstream pipeline of a named project", onWorld(readsNamedProject));

/** Follow two levels of trigger jobs and no third one. */
const stopsAfterTwoLevels = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const child = childPipeline(world.origin, 1002);

  const grandchild = childPipeline(world.origin, 1003);

  const third = childPipeline(world.origin, 1004);

  world.started = [child, grandchild, third];

  world.triggers.set(1002, [trigger(child, 5010, grandchild)]);

  world.triggers.set(1003, [trigger(grandchild, 5011, third)]);

  const record = yield* collect(setting);

  expect(idsOf(record.pipelines?.items)).toEqual(["1001", "1002", "1003"]);

  expect(world.arrivals.get("pipeline 1004")).toBeUndefined();

  expect(extentOf(record.pipelines)).toEqual(["truncated", "limit", 3]);

  // Without the third trigger job no permitted pipeline is left out.
  world.triggers.set(1003, []);

  const whole = yield* collect(setting);

  expect(extentOf(whole.pipelines)).toEqual(["complete", undefined, 3]);
});

it.effect("follows trigger jobs two levels deep and no further", onWorld(stopsAfterTwoLevels));

/** Name a commit that no other part of the sample uses. */
const thirdCommit = "29".repeat(20);

/** Move the merge request to a commit with other files and a pipeline of its own. */
function push(world: World, head: string, id: number) {
  const pushed = pipeline(world.origin, id, {
    sha: head,
  });

  world.head = head;

  world.versionId += 1;

  world.files = addedFiles(`new-${id}`, 21);

  world.listed = [pushed];

  world.started = [];

  world.jobs.set(id, [job(pushed, 5012, "required")]);
}

/** Require the head, the files and the pipeline of the pushed commit and nothing older. */
function expectOnlyPushedCommit(record: ChangeInspection, { files }: World) {
  expect(record.candidate.head).toBe(commits.movedHead);

  expect(record.files?.items.map(pathOf).toSorted()).toEqual(sortedNewPaths(files));

  expect(idsOf(record.pipelines?.items)).toEqual(["1003"]);

  expect(JSON.stringify(record)).not.toContain(commits.head);
}

/** Require that the files and the pipelines were discarded because they moved. */
function expectListsDiscarded(record: ChangeInspection) {
  expect(extentOf(record.files)).toEqual(["unavailable", "changed", 0]);

  expect(extentOf(record.pipelines)).toEqual(["unavailable", "changed", 0]);
}

/** Start again after a push between two pages and keep nothing of the older commit. */
const restartsAfterPush = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  world.files = addedFiles("old", 21);

  /** Push while the second page is read. */
  function pushOnce() {
    push(world, commits.movedHead, 1003);
  }

  changeBeforeRead(world, "files page 2", 1, pushOnce);

  const record = yield* collect(setting);

  expectOnlyPushedCommit(record, world);

  expect(outcome(verdict(record))).toEqual(passed);
});

it.effect("collects again after a push between two file pages", onWorld(restartsAfterPush));

/** Report uncertainty when every attempt sees another push. */
const reportsRepeatedPush = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  world.files = addedFiles("old", 21);

  /** Push during the first attempt. */
  function pushFirst() {
    push(world, commits.movedHead, 1003);
  }

  /** Push during the second attempt. */
  function pushAgain() {
    push(world, thirdCommit, 1004);
  }

  changeBeforeRead(world, "files page 2", 1, pushFirst);

  changeBeforeRead(world, "files page 2", 2, pushAgain);

  const record = yield* collect(setting);

  expectListsDiscarded(record);

  expect(verdict(record).status).not.toBe("passed");
});

it.effect("discards files and pipelines that keep moving", onWorld(reportsRepeatedPush));

/** Add a later attempt of the required job that failed. */
function addFailedRetry(world: World) {
  const parent = firstListed(world);

  world.jobs.set(1001, [job(parent, 5001, "required"), failedJob(parent, 5006, "required")]);
}

/** Retry the required job between the first and the second look, where it fails. */
const showsRetryBetweenLooks = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  /** Add a later attempt that failed. */
  function retryAndFail() {
    addFailedRetry(world);
  }

  beforeSecondLook(world, "jobs 1001 page 1", retryAndFail);

  const record = yield* collect(setting);

  expect(jobOf(record, "1001", "5001").superseded).toBe(true);

  expect(jobOf(record, "1001", "5006").superseded).toBe(false);

  expect(attemptsOf(world)).toBe(2);

  expect(outcome(verdict(record))).toEqual(stopped("failed"));
});

it.effect("shows a retry that failed between the two looks", onWorld(showsRetryBetweenLooks));

/** Include a pipeline that appears between the two looks. */
const includesNewPipeline = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const later = pipeline(world.origin, 1004, {
    status: "failed",
  });

  /** List the new pipeline with its failed job. */
  function startPipeline() {
    world.listed = [...world.listed, later];

    world.jobs.set(1004, [failedJob(later, 5012, "required")]);
  }

  beforeSecondLook(world, "pipelines page 1", startPipeline);

  const record = yield* collect(setting);

  expect(pipelineOf(record, "1004").conclusion).toBe("failure");

  expect(outcome(verdict(record))).toEqual(stopped("failed"));
});

it.effect("includes a pipeline that appears between the two looks", onWorld(includesNewPipeline));

/** Take the new tip of a target branch that moved once. */
const takesNewTip = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  /** Give the target branch a new tip. */
  function moveTarget() {
    world.targetTip = commits.movedTip;
  }

  beforeSecondLook(world, "branch", moveTarget);

  const record = yield* collect(setting);

  expect(record.candidate.targetTip).toBe(commits.movedTip);

  expect(extentOf(record.files)).toEqual(["complete", undefined, 2]);
});

it.effect("collects again for a target branch that moved once", onWorld(takesNewTip));

/** Read once when only the order of the lists changes. */
const ignoresOrder = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const older = olderPipeline(world.origin, 999);

  world.listed = [...world.listed, older];

  /** Turn the pipeline list around. */
  function reversePipelines() {
    world.listed = world.listed.toReversed();
  }

  /** Turn the job list around. */
  function reverseJobs() {
    world.jobs.set(1001, present(world.jobs.get(1001), "jobs").toReversed());
  }

  beforeSecondLook(world, "pipelines page 1", reversePipelines);

  beforeSecondLook(world, "jobs 1001 page 1", reverseJobs);

  const record = yield* collect(setting);

  expect(attemptsOf(world)).toBe(1);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 3]);

  expect(outcome(verdict(record))).toEqual(passed);
});

it.effect("collects once when only the order of lists changes", onWorld(ignoresOrder));

/** Describe a part of the world that moves during every attempt. */
type Restless = {
  /** Title of the test. */
  readonly title: string;
  /** Resource whose second look sees the change. */
  readonly resource: string;
  /** Move the part. Each attempt receives another value. */
  readonly move: (world: World, attempt: number) => void;
  /** Require the discarded parts. */
  readonly expectDiscarded: (record: ChangeInspection) => void;
};

/** List what can move between the two looks of both attempts. */
const restlessParts: readonly Restless[] = [
  {
    title: "drops the tip and the files when the target branch keeps moving",
    resource: "branch",
    /** Give the branch another tip. */
    move: function moveTarget(world, attempt) {
      world.targetTip = attempt === 1 ? commits.movedTip : thirdCommit;
    },
    /** Require an unknown tip. */
    expectDiscarded: function unknownTip(record) {
      expect(record.candidate.targetTip).toBeNull();

      expect(extentOf(record.files)).toEqual(["unavailable", "changed", 0]);
    },
  },
  {
    title: "drops the pipelines when their list keeps moving",
    resource: "pipelines page 1",
    /** Add an older pipeline. */
    move: function addPipeline(world, attempt) {
      const added = olderPipeline(world.origin, 1002 + attempt);

      world.listed = [...world.listed, added];
    },
    /** Require discarded pipelines. */
    expectDiscarded: function noPipelines(record) {
      expect(extentOf(record.pipelines)).toEqual(["unavailable", "changed", 0]);
    },
  },
  {
    title: "drops the jobs of a pipeline that keep moving",
    resource: "jobs 1001 page 1",
    /** Give the optional job another state. */
    move: function changeJob(world, attempt) {
      const parent = firstListed(world);

      const optional = job(parent, 5002, "optional", {
        status: attempt === 1 ? "failed" : "canceled",
      });

      world.jobs.set(1001, [job(parent, 5001, "required"), optional]);
    },
    /** Require discarded jobs and trigger jobs. */
    expectDiscarded: function noJobs(record) {
      const parent = pipelineOf(record, "1001");

      expect(extentOf(parent.jobs)).toEqual(["unavailable", "changed", 0]);

      expect(extentOf(parent.triggers)).toEqual(["unavailable", "changed", 0]);
    },
  },
  {
    title: "drops the pipelines when a started pipeline keeps changing",
    resource: "jobs 1001 page 1",
    /** Give the child pipeline another state, while every list stays the same. */
    move: function changeChild(world, attempt) {
      world.started = [childWith(world.origin, attempt === 1 ? "failed" : "canceled")];
    },
    /** Require discarded pipelines. */
    expectDiscarded: function noStarted(record) {
      expect(extentOf(record.pipelines)).toEqual(["unavailable", "changed", 0]);
    },
  },
];

/** Build the child pipeline of the sound world in the given state. */
function childWith(origin: string, status: string) {
  return childPipeline(origin, 1002, {
    status,
  });
}

/** Read a started pipeline again, although nothing that lists it changed. */
const showsLateChildFailure = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  world.started = [childWith(world.origin, "running")];

  /** Let the child pipeline fail after it was read. */
  function failChild() {
    world.started = [childWith(world.origin, "failed")];
  }

  beforeSecondLook(world, "jobs 1001 page 1", failChild);

  const record = yield* collect(setting);

  expect(pipelineOf(record, "1002")).toMatchObject({
    status: "completed",
    conclusion: "failure",
  });

  expect(attemptsOf(world)).toBe(2);
});

it.effect("shows a child pipeline that failed between the looks", onWorld(showsLateChildFailure));

/** Describe a second read of the started pipeline that fails. */
type LostChild = {
  /** Title of the test. */
  readonly title: string;
  /** Build the failing answer. */
  readonly fault: () => Answer;
};

/** List a refusal and a failure of that read. */
const lostChildren: readonly LostChild[] = [
  {
    title: "does not confirm a started pipeline whose second read is refused",
    fault: forbidden,
  },
  {
    title: "does not confirm a started pipeline whose second read fails",
    fault: serverError,
  },
];

/** Build the scenario of one lost second read of the child pipeline. */
function doubtsLostChild({ fault }: LostChild) {
  /** Fail the read in the second look. */
  return Effect.fn(function* lostChild(setting: Setting) {
    const { world } = setting;

    /** Break the read of the child pipeline. */
    function breakChild() {
      world.broken.set("pipeline 1002", fault());
    }

    beforeSecondLook(world, "pipeline 1002", breakChild);

    const record = yield* collect(setting);

    expect(record.pipelines?.coverage).not.toBe("complete");

    expect(verdict(record, nestedJob).status).not.toBe("passed");
  });
}

for (const row of lostChildren) {
  it.effect(row.title, onWorld(doubtsLostChild(row)));
}

/** Read an unchanged started pipeline once in each look and collect only once. */
const readsChildPerLook = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const record = yield* collect(setting);

  expect(world.arrivals.get("pipeline 1002")).toBe(2);

  // The list already shows the state of the first pipeline, so it needs no request of its own.
  expect(world.arrivals.get("pipeline 1001")).toBeUndefined();

  expect(attemptsOf(world)).toBe(1);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 2]);
});

it.effect("reads an unchanged child pipeline once in each look", onWorld(readsChildPerLook));

/** Build the scenario of one restless part. */
function discardsRestlessPart({ resource, move, expectDiscarded }: Restless) {
  /** Move the part before each second look. */
  return Effect.fn(function* restless(setting: Setting) {
    const { world } = setting;

    /** Move the part during the first attempt. */
    function moveFirst() {
      move(world, 1);
    }

    /** Move the part during the second attempt. */
    function moveSecond() {
      move(world, 2);
    }

    beforeSecondLook(world, resource, moveFirst);

    beforeSecondLookOfRetry(world, resource, moveSecond);

    const record = yield* collect(setting);

    expectDiscarded(record);

    expect(verdict(record).status).not.toBe("passed");
  });
}

for (const row of restlessParts) {
  it.effect(row.title, onWorld(discardsRestlessPart(row)));
}

/** Describe a change during the collection that fails the whole call. */
type Loss = {
  /** Title of the test. */
  readonly title: string;
  /** Change the world during the collection. */
  readonly lose: (world: World) => void;
  /** Expected reason of the failure. */
  readonly reason: string;
};

/** List the losses that leave nothing to report. */
const losses: readonly Loss[] = [
  {
    title: "fails when access to the target ends during the collection",
    /** Hide every project. */
    lose: function hide(world) {
      world.hidden = true;
    },
    reason: "Refused",
  },
  {
    title: "fails when the second look names another source project",
    /** Name a fork as the source. */
    lose: function changeSource(world) {
      world.sourceProjectId = 202;
    },
    reason: "Changed",
  },
  {
    title: "fails when the second look answers with another number",
    /** Answer as another merge request. */
    lose: function changeNumber(world) {
      world.changeNumber = 8;
    },
    reason: "Changed",
  },
  {
    title: "fails when the second look names another target project",
    /** Name an unrelated project as the target. */
    lose: function changeTarget(world) {
      world.targetProjectId = 555;
    },
    reason: "Changed",
  },
];

/** Build the scenario of one loss. */
function failsCall({ lose, reason }: Loss) {
  /** Apply the loss after the first look. */
  return Effect.fn(function* loss(setting: Setting) {
    const { world } = setting;

    /** Apply the loss. */
    function loseNow() {
      lose(world);
    }

    changeBeforeRead(world, "jobs 1001 page 1", 1, loseNow);

    const observed = yield* Effect.result(collect(setting));

    expect(observed).toMatchObject({
      _tag: "Failure",
      failure: {
        reason,
      },
    });
  });
}

for (const row of losses) {
  it.effect(row.title, onWorld(failsCall(row)));
}

/** Send nothing more after the host asks for fewer requests. */
const stopsAtRateLimit = Effect.fn(function* (setting: Setting) {
  setting.world.broken.set("jobs 1001 page 1", throttled());

  const record = yield* collect(setting);

  const last = present(setting.servers.second.requests().at(-1), "request");

  expect(last.path).toContain("/pipelines/1001/jobs?");

  const parent = pipelineOf(record, "1001");

  expect(extentOf(parent.jobs)).toEqual(["unavailable", "rateLimited", 0]);

  expect(extentOf(parent.triggers)).toEqual(["unavailable", "rateLimited", 0]);

  expect(verdict(record).status).not.toBe("passed");
});

it.effect("sends nothing after a rate limit and says so", onWorld(stopsAtRateLimit));

/** Build successful jobs with names and identifiers of their own. */
function manyJobs(holder: WirePipeline, length: number) {
  /** Build one job by its position. */
  function jobAt(_: unknown, index: number) {
    return job(holder, 6000 + index, `job-${index}`);
  }

  return Array.from(
    {
      length,
    },
    jobAt,
  );
}

/** Read five pages of jobs and leave the order of attempts open. */
const limitsJobPages = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  world.jobs.set(1001, manyJobs(parent, 501));

  const record = yield* collect(setting);

  const { jobs } = pipelineOf(record, "1001");

  expect(extentOf(jobs)).toEqual(["truncated", "limit", 500]);

  expect(new Set(jobs.items.map(supersededOf))).toEqual(new Set([null]));

  expect(world.arrivals.get("jobs 1001 page 6")).toBeUndefined();

  expect(outcome(verdict(record))).toEqual(stopped("incompleteCoverage"));
});

it.effect("marks a job list beyond five pages as truncated", onWorld(limitsJobPages));

/** Build as many pipelines of an older commit as asked. */
function olderPipelines(origin: string, length: number) {
  /** Build one older pipeline. */
  function olderAt(id: number) {
    return olderPipeline(origin, id);
  }

  return idsFrom(100, length).map(olderAt);
}

/** Require a list that was cut after three pages, without a read of the fourth. */
function expectCutAfterThreePages(record: ChangeInspection, { arrivals }: World) {
  expect(record.pipelines).toMatchObject({
    coverage: "truncated",
    reason: "limit",
  });

  // Three full pages of the list and the pipeline that a trigger job started.
  expect(record.pipelines?.items).toHaveLength(301);

  expect(arrivals.get("pipelines page 3")).toBeDefined();

  expect(arrivals.get("pipelines page 4")).toBeUndefined();
}

/** Read three pages of pipelines. */
const limitsPipelinePages = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  world.listed = [...world.listed, ...olderPipelines(world.origin, 300)];

  const record = yield* collect(setting);

  expectCutAfterThreePages(record, world);

  expect(outcome(verdict(record))).toEqual(stopped("incompleteCoverage"));
});

it.effect("marks a pipeline list beyond three pages as truncated", onWorld(limitsPipelinePages));

/** Judge the failed pipeline of the head that only the second page lists. */
const judgesSecondPage = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const deciding = pipeline(world.origin, 1001, {
    status: "failed",
  });

  world.listed = [...olderPipelines(world.origin, 100), deciding];

  world.jobs.set(1001, [failedJob(deciding, 5001, "required")]);

  world.triggers.set(1001, []);

  const record = yield* collect(setting);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 101]);

  expect(outcome(verdict(record))).toEqual(stopped("failed"));
});

it.effect("judges a head pipeline on the second page of the list", onWorld(judgesSecondPage));

/** Compare how much the second look read, not only which jobs. */
const comparesReadAmount = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  /** List the last job twice, in the same state. */
  function repeatJob() {
    const jobs = present(world.jobs.get(1001), "jobs");

    world.jobs.set(1001, [...jobs, ...jobs.slice(-1)]);
  }

  beforeSecondLook(world, "jobs 1001 page 1", repeatJob);

  const record = yield* collect(setting);

  expect(pipelineOf(record, "1001").jobs.coverage).not.toBe("complete");

  expect(outcome(verdict(record))).toEqual(stopped("incompleteCoverage"));
});

it.effect("does not confirm jobs that the second look miscounts", onWorld(comparesReadAmount));

/** Describe one address that GitLab reports and the link that the record keeps. */
type ReportedLink = {
  /** Title of the test. */
  readonly title: string;
  /** Build the reported address from the origin of the installation. */
  readonly address: (origin: string) => string;
  /** Build the expected link, or nothing. */
  readonly expected: (origin: string) => string | undefined;
};

/** Address the page of a job below an installation. */
function jobPage(origin: string) {
  return new URL(`${origin}/acme/widgets/-/jobs/5001`);
}

/** Expect no link at all. */
function noLink() {
  return undefined;
}

/** List addresses that begin like one of the installation and say more than a link may. */
const reportedLinks: readonly ReportedLink[] = [
  {
    title: "omits a link with user information",
    /** Put a name and a word in front of the host. */
    address: function withUser(origin) {
      const address = jobPage(origin);

      address.username = "name";

      address.password = "word";

      return address.href;
    },
    expected: noLink,
  },
  {
    title: "omits a link with a user name alone",
    /** Put only a name in front of the host. */
    address: function withName(origin) {
      const address = jobPage(origin);

      address.username = "name";

      return address.href;
    },
    expected: noLink,
  },
  {
    title: "omits a link with a password alone",
    /** Put only a word in front of the host. */
    address: function withWord(origin) {
      const address = jobPage(origin);

      address.password = "word";

      return address.href;
    },
    expected: noLink,
  },
  {
    title: "keeps a link with dot segments in its resolved form",
    /** Take a detour through another directory. */
    address: function withDots(origin) {
      return `${origin}/acme/other/../widgets/-/jobs/5001`;
    },
    /** Expect the address without the detour. */
    expected: function resolved(origin) {
      return jobPage(origin).href;
    },
  },
  {
    title: "omits a link to a host that only begins like the installation's",
    /** Extend the name of the host. */
    address: function lookalike(origin) {
      const address = jobPage(origin);

      address.hostname = `${address.hostname}.example.test`;

      return address.href;
    },
    expected: noLink,
  },
];

/** Build the scenario of one reported address. */
function keepsSafeLink({ address, expected }: ReportedLink) {
  /** Report the address for a pipeline and its job. */
  return Effect.fn(function* reportedLink(setting: Setting) {
    const { world } = setting;

    const parent = pipeline(world.origin, 1001, {
      web_url: address(world.origin),
    });

    world.listed = [parent];

    world.jobs.set(1001, [
      job(parent, 5001, "required", {
        web_url: address(world.origin),
      }),
    ]);

    const record = yield* collect(setting);

    expect(pipelineOf(record, "1001").link).toBe(expected(world.origin));

    expect(jobOf(record, "1001", "5001").link).toBe(expected(world.origin));
  });
}

for (const row of reportedLinks) {
  it.effect(row.title, onWorld(keepsSafeLink(row)));
}

/** Describe a listed pipeline that another project ran. */
type ForeignRun = {
  /** Title of the test. */
  readonly title: string;
  /** List the pipeline of the other project. */
  readonly arrange: (world: World) => void;
  /** Identifier of that pipeline. */
  readonly id: string;
  /** Identifier of the project that ran it. */
  readonly project: string;
};

/** List a pipeline of a fork and one of an unrelated project. */
const foreignRuns: readonly ForeignRun[] = [
  {
    title: "cites the fork for the pipeline that the fork ran",
    /** Propose the change from the fork, which ran its pipeline. */
    arrange: function listFork(world) {
      const forked = pipeline(world.origin, 1001, {
        project_id: 202,
      });

      world.sourceProjectId = 202;

      world.listed = [forked];

      world.jobs.set(1001, [job(forked, 5001, "required")]);

      world.triggers.set(1001, []);
    },
    id: "1001",
    project: "202",
  },
  {
    title: "cites the unrelated project for the pipeline that it ran",
    /** Add a pipeline of a project that nobody permitted. */
    arrange: function listForeign(world) {
      const foreign = pipeline(world.origin, 2001, {
        project_id: 555,
      });

      world.listed = [...world.listed, foreign];
    },
    id: "2001",
    project: "555",
  },
];

/** Build the scenario of one foreign run. */
function citesProducer({ arrange, id, project }: ForeignRun) {
  /** Read the citation of the listed pipeline. */
  return Effect.fn(function* producer(setting: Setting) {
    arrange(setting.world);

    const record = yield* collect(setting);

    expect(pipelineOf(record, id).citation.repositoryId).toBe(project);
  });
}

for (const row of foreignRuns) {
  it.effect(row.title, onWorld(citesProducer(row)));
}

/** Change the digest of a pipeline when its state changes. */
const digestsState = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const green = yield* collect(setting);

  world.listed = [
    pipeline(world.origin, 1001, {
      status: "failed",
    }),
  ];

  const red = yield* collect(setting);

  expect(pipelineOf(red, "1001").citation.digest).not.toBe(
    pipelineOf(green, "1001").citation.digest,
  );
});

it.effect("gives another digest to a pipeline in another state", onWorld(digestsState));

/** Doubt a list in which a job appears on two pages. */
const doubtsRepeatedJob = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  const jobs = manyJobs(parent, 100);

  world.jobs.set(1001, [...jobs, ...jobs.slice(-1)]);

  const record = yield* collect(setting);

  expect(pipelineOf(record, "1001").jobs.coverage).not.toBe("complete");
});

it.effect("does not call a list with a repeated job complete", onWorld(doubtsRepeatedJob));

/** Omit an address outside the installation. */
const dropsForeignLink = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const elsewhere = "https://other.example.test/acme/widgets/-";

  const parent = pipeline(world.origin, 1001, {
    web_url: `${elsewhere}/pipelines/1001`,
  });

  const foreign = job(parent, 5001, "required", {
    web_url: `${elsewhere}/jobs/5001`,
  });

  const own = job(parent, 5002, "optional", {
    web_url: `${world.origin}/acme/widgets/-/jobs/5002`,
  });

  world.listed = [parent];

  world.jobs.set(1001, [foreign, own]);

  const record = yield* collect(setting);

  expect(pipelineOf(record, "1001").link).toBeUndefined();

  expect(jobOf(record, "1001", "5001").link).toBeUndefined();

  expect(jobOf(record, "1001", "5002").link).toBe(own.web_url);
});

it.effect("links only addresses of the installation", onWorld(dropsForeignLink));

/** Pair one state of GitLab with its record. */
type StateRow = readonly [
  status: string,
  failureReason: string | undefined,
  progress: Progress,
  conclusion: Conclusion | null,
];

/** List every state of a job that the collector distinguishes. */
const states: readonly StateRow[] = [
  ["created", undefined, "queued", null],
  ["waiting_for_resource", undefined, "queued", null],
  ["waiting_for_callback", undefined, "queued", null],
  ["preparing", undefined, "queued", null],
  ["pending", undefined, "queued", null],
  ["scheduled", undefined, "queued", null],
  ["running", undefined, "running", null],
  ["canceling", undefined, "running", null],
  ["success", undefined, "completed", "success"],
  ["failed", "script_failure", "completed", "failure"],
  ["failed", "job_execution_timeout", "completed", "timedOut"],
  ["failed", "stuck_or_timeout_failure", "completed", "timedOut"],
  ["canceled", undefined, "completed", "cancelled"],
  ["skipped", undefined, "completed", "skipped"],
  ["manual", undefined, "completed", "actionRequired"],
];

/** Translate each state of a job into progress and conclusion. */
const translatesStates = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  /** Build the job of one state. */
  function jobFor([status, failureReason]: StateRow, index: number) {
    const built = job(parent, 5001 + index, `state-${index}`, {
      status,
    });

    if (failureReason === undefined) {
      return built;
    }

    return {
      ...built,
      failure_reason: failureReason,
    };
  }

  world.jobs.set(1001, states.map(jobFor));

  const record = yield* collect(setting);

  /** Require the record of one state. */
  function compare([, failureReason, progress, conclusion]: StateRow, index: number) {
    const observed = jobOf(record, "1001", String(5001 + index));

    expect(observed).toMatchObject({
      status: progress,
      conclusion,
    });

    expect(observed.failureReason).toBe(failureReason);
  }

  states.forEach(compare);
});

it.effect("translates every state of a job", onWorld(translatesStates));

/** Refuse a list with a state that the collector does not know. */
const rejectsUnknownState = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  world.jobs.set(1001, [
    job(parent, 5001, "required", {
      status: "teleported",
    }),
  ]);

  const record = yield* collect(setting);

  expect(extentOf(pipelineOf(record, "1001").jobs)).toEqual(["unavailable", "invalid", 0]);
});

it.effect("marks a job list with an unknown state as invalid", onWorld(rejectsUnknownState));

/** Ask for a repository without a change and send nothing. */
const requiresChange = Effect.fn(function* (setting: Setting) {
  const { host, servers } = setting;

  const request: RepositoryLookup = {
    ...lookup(),
    reference: {
      kind: "alias",
      alias: secondSite.alias,
    },
  };

  const reader = gitlabPipelines(gitlabInstance(host));

  const observed = yield* Effect.result(inspectPipelines(host, reader, request));

  expect(observed).toMatchObject({
    _tag: "Failure",
  });

  expect(servers.second.requests()).toEqual([]);
});

it.effect("refuses a repository without a change before any request", onWorld(requiresChange));

/** Read the address of a request. */
function addressAsked({
  path,
}: {
  /** Address of the request with its query. */
  readonly path: string;
}) {
  return path;
}

/** Build the address below which the server keeps its projects. */
function projectsRoot({ servers }: Setting) {
  return `${new URL(servers.second.apiRoot).pathname}/projects`;
}

/** List the addresses of all requests about a project. */
function projectRequests(setting: Setting) {
  const root = `${projectsRoot(setting)}/`;

  /** Detect a request about a project. */
  function isAboutProject(address: string) {
    return address.startsWith(root);
  }

  return setting.servers.second.requests().map(addressAsked).filter(isAboutProject);
}

/** Address the target by its path, and never by its number. */
const addressesTargetByPath = Effect.fn(function* (setting: Setting) {
  yield* collect(setting);

  const target = `${projectsRoot(setting)}/${targetPath}`;

  /** Detect a request that is neither the target nor below it. */
  function isOutsideTarget(address: string) {
    const isBelow = address.startsWith(`${target}/`);

    return !isBelow && address !== target;
  }

  const requests = projectRequests(setting);

  expect(requests).toContain(target);

  expect(requests.filter(isOutsideTarget)).toEqual([]);
});

it.effect("addresses the target by its encoded path only", onWorld(addressesTargetByPath));

/** Select the addresses that concern one pipeline. */
function requestsAbout(addresses: readonly string[], pipelineId: number) {
  /** Detect a request about the pipeline. */
  function isAboutPipeline(address: string) {
    return address.includes(`/pipelines/${pipelineId}`);
  }

  return addresses.filter(isAboutPipeline);
}

/** Require that a pipeline was asked for, and only below the root of its project. */
function expectPipelineAskedBelow(
  addresses: readonly string[],
  pipelineId: number,
  projectRoot: string,
) {
  /** Detect a request below the project. */
  function isBelowProject(address: string) {
    return address.startsWith(`${projectRoot}/`);
  }

  const aboutPipeline = requestsAbout(addresses, pipelineId);

  expect(aboutPipeline).not.toEqual([]);

  expect(aboutPipeline.filter(isBelowProject)).toEqual(aboutPipeline);
}

/** Address a named further project by its number. */
const addressesNamedProject = Effect.fn(function* (setting: Setting) {
  moveChildAway(setting.world);

  yield* collect(setting, {
    projects: ["555"],
  });

  const root = projectsRoot(setting);

  /** Detect a request that names the target by its number. */
  function namesTargetNumber(address: string) {
    return address.startsWith(`${root}/201`);
  }

  const requests = projectRequests(setting);

  expectPipelineAskedBelow(requests, 2001, `${root}/555`);

  expect(requests.filter(namesTargetNumber)).toEqual([]);
});

it.effect("addresses a named further project by its number", onWorld(addressesNamedProject));

/** Describe a change with many files and what the collector keeps of them. */
type ManyFiles = {
  /** Title of the test. */
  readonly title: string;
  /** Number of files of the change. */
  readonly length: number;
  /** Expected extent of the files. */
  readonly expected: ReturnType<typeof extentOf>;
  /** Expected judgement. */
  readonly judgement: ReturnType<typeof outcome>;
};

/** List a change at the limit of files and one beyond it. */
const fileLimits: readonly ManyFiles[] = [
  {
    title: "reads fifty pages of files completely",
    length: 1000,
    expected: ["complete", undefined, 1000],
    judgement: passed,
  },
  {
    title: "marks files beyond fifty pages as truncated",
    length: 1001,
    expected: ["truncated", "limit", 1000],
    judgement: stopped("incompleteCoverage"),
  },
];

/** Build the scenario of one large change. */
function limitsFiles({ length, expected, judgement }: ManyFiles) {
  /** Count the pages that were asked for and judge the record. */
  return Effect.fn(function* largeChange(setting: Setting) {
    const { world } = setting;

    world.files = addedFiles("notes", length);

    const record = yield* collect(setting);

    expect(extentOf(record.files)).toEqual(expected);

    expect(world.arrivals.get("files page 50")).toBe(1);

    expect(world.arrivals.get("files page 51")).toBeUndefined();

    expect(outcome(verdict(record))).toEqual(judgement);
  });
}

for (const row of fileLimits) {
  it.effect(row.title, onWorld(limitsFiles(row)));
}

/** Build as many trigger jobs as asked that started nothing. */
function idleTriggers(holder: WirePipeline, length: number) {
  /** Build one further trigger job by its position. */
  function triggerAt(_: unknown, index: number) {
    return {
      ...trigger(holder, 7000 + index, null),
      name: `trigger-${index}`,
    };
  }

  return Array.from(
    {
      length,
    },
    triggerAt,
  );
}

/** Build the sound trigger job of the sample and as many others that started nothing. */
function manyTriggers(holder: WirePipeline, child: WirePipeline, length: number) {
  return [trigger(holder, 5003, child), ...idleTriggers(holder, length - 1)];
}

/** Describe a list of trigger jobs and what the collector knows about it. */
type ManyTriggers = {
  /** Title of the test. */
  readonly title: string;
  /** Number of trigger jobs of the first pipeline. */
  readonly length: number;
  /** Expected extent of the trigger jobs. */
  readonly expected: ReturnType<typeof extentOf>;
  /** Expected mark of a later attempt on every trigger job. */
  readonly mark: PipelineJob["superseded"];
  /** Expected judgement of the job behind the trigger job. */
  readonly nested: ReturnType<typeof outcome>;
};

/** List trigger jobs at the limit of two pages and one beyond it. */
const triggerLimits: readonly ManyTriggers[] = [
  {
    title: "reads two pages of trigger jobs completely",
    length: 200,
    expected: ["complete", undefined, 200],
    mark: false,
    nested: passed,
  },
  {
    title: "marks trigger jobs beyond two pages as truncated",
    length: 201,
    expected: ["truncated", "limit", 200],
    mark: null,
    nested: stopped("incompleteCoverage"),
  },
];

/** Require the extent of the trigger jobs, one mark on all of them and no third page. */
function expectTriggerList(
  { triggers }: Pipeline,
  { arrivals }: World,
  { expected, mark }: Pick<ManyTriggers, "expected" | "mark">,
) {
  expect(extentOf(triggers)).toEqual(expected);

  expect(new Set(triggers.items.map(supersededOf))).toEqual(new Set([mark]));

  expect(arrivals.get("triggers 1001 page 3")).toBeUndefined();
}

/** Build the scenario of one long list of trigger jobs. */
function limitsTriggers({ length, expected, mark, nested }: ManyTriggers) {
  /** Judge a direct job and the job behind a trigger job. */
  return Effect.fn(function* longList(setting: Setting) {
    const { world } = setting;

    const parent = firstListed(world);

    const child = present(world.started[0], "child pipeline");

    world.triggers.set(1001, manyTriggers(parent, child, length));

    const record = yield* collect(setting);

    expectTriggerList(pipelineOf(record, "1001"), world, {
      expected,
      mark,
    });

    expect(outcome(verdict(record, nestedJob))).toEqual(nested);

    expect(outcome(verdict(record))).toEqual(passed);
  });
}

for (const row of triggerLimits) {
  it.effect(row.title, onWorld(limitsTriggers(row)));
}

/** Cut the same trigger jobs at the page limit first and by the count of the host afterwards. */
const comparesCutReason = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const child = present(world.started[0], "child pipeline");

  const triggers = manyTriggers(firstListed(world), child, 201);

  world.triggers.set(1001, triggers);

  /** End the list after its second page, while the total still counts one more job. */
  function endEarly() {
    world.broken.set(
      "triggers 1001 page 2",
      success(triggers.slice(100, 200), {
        "x-next-page": "",
        "x-total": "201",
      }),
    );
  }

  beforeSecondLook(world, "triggers 1001 page 2", endEarly);

  const record = yield* collect(setting);

  expect(attemptsOf(world)).toBe(2);

  expect(extentOf(pipelineOf(record, "1001").triggers)).toEqual(["truncated", "count", 200]);
});

it.effect("collects again for a list that is cut for another reason", onWorld(comparesCutReason));

/** List the given pipelines of the head, each with a successful required job. */
function crowdWorld(world: World, ids: readonly number[]) {
  /** Build one pipeline of the head. */
  function headPipeline(id: number) {
    return pipeline(world.origin, id);
  }

  world.listed = ids.map(headPipeline);

  world.started = [];

  world.triggers.clear();

  for (const listed of world.listed) {
    world.jobs.set(listed.id, [job(listed, listed.id + 5000, "required")]);
  }
}

/** Count the pipelines whose first page of jobs was asked for. */
function pipelinesAsked({ arrivals }: World) {
  /** Detect the first page of a job list. */
  function isFirstJobPage(resource: string) {
    return /^jobs [0-9]+ page 1$/u.test(resource);
  }

  return [...arrivals.keys()].filter(isFirstJobPage).length;
}

/** Describe the pipelines of the head and what the collector reads of them. */
type Crowd = {
  /** Title of the test. */
  readonly title: string;
  /** Number of pipelines of the head. */
  readonly length: number;
  /** Expected extent of the pipelines. */
  readonly expected: ReturnType<typeof extentOf>;
  /** Number of reads of the jobs of the lowest pipeline. */
  readonly lowestReads: number | undefined;
  /** Expected judgement. */
  readonly judgement: ReturnType<typeof outcome>;
};

/** List the head pipelines at their limit and one beyond it. */
const crowds: readonly Crowd[] = [
  {
    title: "reads the jobs of ten pipelines of the head",
    length: 10,
    expected: ["complete", undefined, 10],
    lowestReads: 2,
    judgement: passed,
  },
  {
    title: "leaves the lowest of eleven pipelines of the head unread",
    length: 11,
    expected: ["truncated", "limit", 11],
    lowestReads: undefined,
    judgement: stopped("incompleteCoverage"),
  },
];

/** Build the scenario of one number of head pipelines. */
function limitsHeads({ length, expected, lowestReads, judgement }: Crowd) {
  /** Read the highest identifiers first. */
  return Effect.fn(function* crowd(setting: Setting) {
    const { world } = setting;

    // The highest identifiers stay the same, so only the lowest one is added for the limit.
    const ids = crowdHeadIds.slice(-length);

    crowdWorld(world, ids);

    const record = yield* collect(setting);

    expect(extentOf(record.pipelines)).toEqual(expected);

    expect(pipelinesAsked(world)).toBe(10);

    expect(world.arrivals.get(`jobs ${present(ids[0], "lowest")} page 1`)).toBe(lowestReads);

    expect(outcome(verdict(record))).toEqual(judgement);
  });
}

for (const row of crowds) {
  it.effect(row.title, onWorld(limitsHeads(row)));
}

/** Let each of ten head pipelines start the given number of child pipelines. */
function startChildren(world: World, perHead: number) {
  crowdWorld(world, crowdHeadIds.slice(0, 10));

  const unused = [...crowdChildIds];

  /** Start the children of one head pipeline. */
  function startChildrenBehind(holder: WirePipeline) {
    /** Start one child behind a trigger job of its own name. */
    function childAt(id: number, index: number) {
      const child = childPipeline(world.origin, id);

      world.started = [...world.started, child];

      world.jobs.set(id, []);

      return {
        ...trigger(holder, id + 6000, child),
        name: `child-${index}`,
      };
    }

    world.triggers.set(holder.id, unused.splice(0, perHead).map(childAt));
  }

  world.listed.forEach(startChildrenBehind);
}

/** Describe the children of ten head pipelines and what the collector reads. */
type Family = {
  /** Title of the test. */
  readonly title: string;
  /** Number of child pipelines of each head pipeline. */
  readonly perHead: number;
  /** Expected extent of the pipelines. */
  readonly expected: ReturnType<typeof extentOf>;
  /** Expected judgement. */
  readonly judgement: ReturnType<typeof outcome>;
};

/** List children that fit the limit of all pipelines and children that exceed it. */
const families: readonly Family[] = [
  {
    title: "reads ten pipelines of the head and ten children",
    perHead: 1,
    expected: ["complete", undefined, 20],
    judgement: passed,
  },
  {
    title: "reads no more than twenty pipelines together",
    perHead: 2,
    expected: ["truncated", "limit", 20],
    judgement: stopped("incompleteCoverage"),
  },
];

/** Build the scenario of one family of pipelines. */
function limitsAllPipelines({ perHead, expected, judgement }: Family) {
  /** Count the pipelines that were read. */
  return Effect.fn(function* family(setting: Setting) {
    const { world } = setting;

    startChildren(world, perHead);

    const record = yield* collect(setting);

    expect(extentOf(record.pipelines)).toEqual(expected);

    expect(pipelinesAsked(world)).toBe(20);

    expect(outcome(verdict(record))).toEqual(judgement);
  });
}

for (const row of families) {
  it.effect(row.title, onWorld(limitsAllPipelines(row)));
}

/** Read a pipeline once that two trigger jobs of one pipeline name. */
const listsSharedChildOnce = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  const child = present(world.started[0], "child pipeline");

  const again = {
    ...trigger(parent, 5011, child),
    name: "again",
  };

  world.triggers.set(1001, [trigger(parent, 5003, child), again]);

  const record = yield* collect(setting);

  expect(idsOf(record.pipelines?.items)).toEqual(["1001", "1002"]);

  // One read belongs to the first look and one to the second.
  expect(world.arrivals.get("jobs 1002 page 1")).toBe(2);
});

it.effect("lists a pipeline once that two trigger jobs started", onWorld(listsSharedChildOnce));

/** Name one failed attempt of a job. */
type FailedAttempt = readonly [id: number, name: string];

/** Describe the failed jobs and whose logs the collector reads. */
type LogSelection = {
  /** Title of the test. */
  readonly title: string;
  /** Failed attempts, the earlier ones first. */
  readonly attempts: readonly FailedAttempt[];
  /** Jobs whose logs are asked for. */
  readonly asked: readonly number[];
  /** Jobs whose logs are left alone. */
  readonly unasked: readonly number[];
};

/** List failed jobs beyond the limit of logs and few failed jobs. */
const logSelections: readonly LogSelection[] = [
  {
    title: "asks the five logs of the failed jobs that count",
    attempts: [
      [5005, "lint"],
      [5006, "unit"],
      [5007, "lint"],
      [5008, "unit"],
      [5009, "build"],
      [5010, "docs"],
      [5011, "types"],
    ],
    asked: [5007, 5008, 5009, 5010, 5011],
    unasked: [5005, 5006],
  },
  {
    title: "reads the log of a replaced attempt while room remains",
    attempts: [
      [5005, "lint"],
      [5007, "lint"],
    ],
    asked: [5005, 5007],
    unasked: [],
  },
];

/** List the reads of logs in a stable order. */
function logsAsked({ arrivals }: World) {
  /** Detect the read of a log. */
  function isLog(resource: string) {
    return resource.startsWith("log ");
  }

  return [...arrivals.keys()].filter(isLog).toSorted();
}

/** Name the read of one log. */
function logRead(id: number) {
  return `log ${id}`;
}

/** Build the scenario of one set of failed jobs. */
function selectsLogs({ attempts, asked, unasked }: LogSelection) {
  /** Compare the logs that were read with the jobs that count. */
  return Effect.fn(function* selection(setting: Setting) {
    const { world } = setting;

    const parent = firstListed(world);

    /** Build one failed attempt. */
    function attemptOf([id, name]: FailedAttempt) {
      return failedJob(parent, id, name);
    }

    world.jobs.set(1001, attempts.map(attemptOf));

    world.triggers.set(1001, []);

    const record = yield* collect(setting);

    expect(logsAsked(world)).toEqual(asked.map(logRead));

    for (const id of asked) {
      expect(jobOf(record, "1001", String(id)).excerpt?.coverage).toBe("complete");
    }

    for (const id of unasked) {
      expect(jobOf(record, "1001", String(id)).excerpt?.coverage).not.toBe("complete");
    }
  });
}

for (const row of logSelections) {
  it.effect(row.title, onWorld(selectsLogs(row)));
}

/** Hold how far a case moved the time ahead. */
type Delay = {
  /** Milliseconds to add to the time of the present clock. */
  millis: number;
};

/** Build a clock that runs ahead of the present one by the delay. */
function delayedClock(clock: Clock.Clock, delay: Delay): Clock.Clock {
  /** Read the shifted time in milliseconds. */
  function currentTimeMillisUnsafe() {
    return clock.currentTimeMillisUnsafe() + delay.millis;
  }

  /** Read the shifted time in nanoseconds. */
  function currentTimeNanosUnsafe() {
    return clock.currentTimeNanosUnsafe() + BigInt(delay.millis) * 1_000_000n;
  }

  /** Read the shifted monotonic time. */
  function monotonicTimeNanosUnsafe() {
    return clock.monotonicTimeNanosUnsafe() + BigInt(delay.millis) * 1_000_000n;
  }

  /** Wait as the present clock does. */
  function sleep(duration: Parameters<Clock.Clock["sleep"]>[0]) {
    return clock.sleep(duration);
  }

  return {
    currentTimeMillisUnsafe,
    currentTimeMillis: Effect.sync(currentTimeMillisUnsafe),
    currentTimeNanosUnsafe,
    currentTimeNanos: Effect.sync(currentTimeNanosUnsafe),
    monotonicTimeNanosUnsafe,
    monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
    sleep,
  };
}

/** Run the collector with a clock that a case can move ahead. */
function collectDelayed(setting: Setting, delay: Delay) {
  return Clock.clockWith(
    /** Put the delayed clock in place of the present one. */
    function withDelay(clock) {
      const delayed = delayedClock(clock, delay);

      return collect(setting).pipe(Effect.provideService(Clock.Clock, delayed));
    },
  );
}

/** Describe how late the second look ends and what follows for the log. */
type SecondLookEnd = {
  /** Title of the test. */
  readonly title: string;
  /** Time that passes before the second look. */
  readonly millis: number;
  /** Reads of logs. */
  readonly asked: readonly string[];
  /** Whether the excerpt is complete. */
  readonly isQuoted: boolean;
};

/** List a time before the last start of a log and one after it. */
const secondLookEnds: readonly SecondLookEnd[] = [
  {
    title: "reads a log ten seconds after the start",
    millis: 10_000,
    asked: ["log 5001"],
    isQuoted: true,
  },
  {
    title: "starts no log later than fifty seconds after the start",
    millis: 51_000,
    asked: [],
    isQuoted: false,
  },
];

/** Build the scenario of one late second look. */
function limitsLogStart({ millis, asked, isQuoted }: SecondLookEnd) {
  /** Move the time before the second look. */
  return Effect.fn(function* lateLook(setting: Setting) {
    const { world } = setting;

    const delay = {
      millis: 0,
    };

    failRequiredJob(world);

    /** Let the time pass. */
    function passTime() {
      delay.millis = millis;
    }

    beforeSecondLook(world, "branch", passTime);

    const record = yield* collectDelayed(setting, delay);

    const { excerpt } = jobOf(record, "1001", "5001");

    expect(logsAsked(world)).toEqual(asked);

    expect(excerpt?.coverage === "complete").toBe(isQuoted);

    expect(pipelineOf(record, "1001").jobs.coverage).toBe("complete");
  });
}

for (const row of secondLookEnds) {
  it.effect(row.title, onWorld(limitsLogStart(row)));
}

/** Describe how late a retry between the two looks is seen and what follows. */
type LateRetry = {
  /** Title of the test. */
  readonly title: string;
  /** Time that passes before the second look. */
  readonly millis: number;
  /** Number of reads of the first page of files. */
  readonly fileReads: number;
  /** Expected extent of the jobs. */
  readonly jobs: ReturnType<typeof extentOf>;
  /** Expected extent of the trigger jobs. */
  readonly triggers: ReturnType<typeof extentOf>;
  /** Expected judgement. */
  readonly judgement: ReturnType<typeof outcome>;
};

/** List a time within the limit of a second attempt and one beyond it. */
const lateRetries: readonly LateRetry[] = [
  {
    title: "collects again for a retry seen after ten seconds",
    millis: 10_000,
    fileReads: 2,
    jobs: ["complete", undefined, 2],
    triggers: ["complete", undefined, 1],
    judgement: stopped("failed"),
  },
  {
    title: "starts no second attempt after forty seconds",
    millis: 41_000,
    fileReads: 1,
    jobs: ["unavailable", "changed", 0],
    triggers: ["unavailable", "changed", 0],
    judgement: stopped("incompleteCoverage"),
  },
];

/** Build the scenario of one late retry. */
function limitsRepeat({ millis, fileReads, jobs, triggers, judgement }: LateRetry) {
  /** Retry the job and move the time before the second look. */
  return Effect.fn(function* lateRetry(setting: Setting) {
    const { world } = setting;

    const delay = {
      millis: 0,
    };

    /** Add a later attempt that failed, after some time. */
    function retryLate() {
      delay.millis = millis;

      addFailedRetry(world);
    }

    beforeSecondLook(world, "jobs 1001 page 1", retryLate);

    const record = yield* collectDelayed(setting, delay);

    const holder = pipelineOf(record, "1001");

    expect(attemptsOf(world)).toBe(fileReads);

    expect(extentOf(holder.jobs)).toEqual(jobs);

    expect(extentOf(holder.triggers)).toEqual(triggers);

    expect(outcome(verdict(record))).toEqual(judgement);
  });
}

for (const row of lateRetries) {
  it.effect(row.title, onWorld(limitsRepeat(row)));
}

/** Describe a green pipeline that tested another commit than the head. */
type MergedPipeline = {
  /** Title of the test. */
  readonly title: string;
  /** Reference of the pipeline. */
  readonly ref: string;
  /** Expected kind of the pipeline. */
  readonly kind: Pipeline["kind"];
};

/** List the pipelines of a merged result and of a merge train. */
const mergedPipelines: readonly MergedPipeline[] = [
  {
    title: "does not pass the head with the pipeline of a merged result",
    ref: "refs/merge-requests/7/merge",
    kind: "mergedResult",
  },
  {
    title: "does not pass the head with the pipeline of a merge train",
    ref: "refs/merge-requests/7/train",
    kind: "mergeTrain",
  },
];

/** Build the scenario of one pipeline of another commit. */
function rejectsMergedPipeline({ ref, kind }: MergedPipeline) {
  /** Judge the head and the merge commit. */
  return Effect.fn(function* merged(setting: Setting) {
    const { world } = setting;

    const other = pipeline(world.origin, 1001, {
      ref,
      sha: commits.merge,
    });

    world.listed = [other];

    world.started = [];

    world.triggers.clear();

    world.jobs.set(1001, [job(other, 5001, "required")]);

    const record = yield* collect(setting);

    const ofMerge = judgeChange(record, {
      candidate: {
        kind: "merge",
      },
      checks: [requiredJob],
    });

    expect(pipelineOf(record, "1001").kind).toBe(kind);

    expect(outcome(verdict(record))).toEqual(stopped("wrongRevision"));

    expect(outcome(ofMerge)).toEqual(stopped("candidateUnresolved"));
  });
}

for (const row of mergedPipelines) {
  it.effect(row.title, onWorld(rejectsMergedPipeline(row)));
}

/** Describe one list that the host fails to deliver. */
type FailedList = {
  /** Title of the test. */
  readonly title: string;
  /** Resource that fails. */
  readonly resource: string;
  /** Read the part of the record that the failure concerns. */
  readonly part: ReadPart;
};

/** List the jobs and the pipelines as lists that can fail. */
const failedLists: readonly FailedList[] = [
  {
    title: "marks a job list that the host fails to deliver as unavailable",
    resource: "jobs 1001 page 1",
    part: jobsPart,
  },
  {
    title: "marks a pipeline list that the host fails to deliver as unavailable",
    resource: "pipelines page 1",
    part: pipelinesPart,
  },
];

/** Build the scenario of one failing list. */
function keepsFailure({ resource, part }: FailedList) {
  /** Judge the sound list and then the failing one. */
  return Effect.fn(function* fail(setting: Setting) {
    const sound = yield* collect(setting);

    setting.world.broken.set(resource, serverError());

    const record = yield* collect(setting);

    expect(outcome(verdict(sound))).toEqual(passed);

    expect(part(record)).toEqual(["unavailable", undefined, 0]);

    expect(outcome(verdict(record))).toEqual(stopped("incompleteCoverage"));
  });
}

for (const row of failedLists) {
  it.effect(row.title, onWorld(keepsFailure(row)));
}

/** Describe one resource whose second read fails. */
type LostRead = {
  /** Title of the test. */
  readonly title: string;
  /** Resource whose second look fails. */
  readonly resource: string;
  /** Build the failing answer. */
  readonly fault: () => Answer;
  /** Read the parts of the record that the failure concerns. */
  readonly parts: readonly ReadPart[];
  /** Optionally another requirement, which depends on the resource. */
  readonly check?: RequiredCheck;
};

/** List a refusal and a failure of the second read of everything that the parts depend on. */
const lostReads: readonly LostRead[] = [
  {
    title: "does not confirm pipelines whose second read is refused",
    resource: "pipelines page 1",
    fault: forbidden,
    parts: [pipelinesPart],
  },
  {
    title: "does not confirm pipelines whose second read fails",
    resource: "pipelines page 1",
    fault: serverError,
    parts: [pipelinesPart],
  },
  {
    title: "does not confirm jobs whose second read is refused",
    resource: "jobs 1001 page 1",
    fault: forbidden,
    parts: [jobsPart],
  },
  {
    title: "does not confirm jobs whose second read fails",
    resource: "jobs 1001 page 1",
    fault: serverError,
    parts: [jobsPart],
  },
  {
    title: "does not confirm anything when the second read of the merge request fails",
    resource: "change",
    fault: serverError,
    parts: [filesPart, pipelinesPart],
  },
  {
    title: "does not confirm anything when the second read of the version is refused",
    resource: "versions",
    fault: forbidden,
    parts: [filesPart, pipelinesPart],
  },
  {
    title: "does not confirm anything when the second read of the version fails",
    resource: "versions",
    fault: serverError,
    parts: [filesPart, pipelinesPart],
  },
  {
    title: "does not confirm files when the second read of the target branch fails",
    resource: "branch",
    fault: serverError,
    parts: [filesPart],
  },
  {
    title: "does not confirm trigger jobs whose second read is refused",
    resource: "triggers 1001 page 1",
    fault: forbidden,
    parts: [triggersPart],
    check: nestedJob,
  },
  {
    title: "does not confirm trigger jobs whose second read fails",
    resource: "triggers 1001 page 1",
    fault: serverError,
    parts: [triggersPart],
    check: nestedJob,
  },
];

/** Build the scenario of one lost second read. */
function doubtsLostRead({ resource, fault, parts, check = requiredJob }: LostRead) {
  /** Judge a confirmed collection and then one without its confirmation. */
  return Effect.fn(function* lose(setting: Setting) {
    const { world } = setting;

    const sound = yield* collect(setting);

    const soundReads = present(world.arrivals.get(resource), "reads");

    /** Break the resource. */
    function breakResource() {
      world.broken.set(resource, fault());
    }

    // The count of reads runs on across both collections, and the second look reads a resource
    // last. So its read in the next collection has twice the number of the sound reads. A fixed
    // addition would not do, because the merge request is read more often than the other resources.
    const secondLookRead = soundReads * 2;

    changeBeforeRead(world, resource, secondLookRead, breakResource);

    const record = yield* collect(setting);

    expect(outcome(verdict(sound, check))).toEqual(passed);

    // No read follows the broken one, so it was that of the second look.
    expect(world.arrivals.get(resource)).toBe(secondLookRead);

    for (const part of parts) {
      expect(part(record)?.[0]).not.toBe("complete");
    }

    expect(verdict(record, check).status).not.toBe("passed");
  });
}

for (const row of lostReads) {
  it.effect(row.title, onWorld(doubtsLostRead(row)));
}

/** Describe a list page that does not say whether another one follows. */
type UnannouncedPage = {
  /** Title of the test. */
  readonly title: string;
  /** Resource of the page. */
  readonly resource: string;
  /** Select the items that the page holds. */
  readonly held: (world: World) => readonly unknown[];
  /** Read the part of the record that the list fills. */
  readonly part: ReadPart;
};

/** List a page of each kind without the header of the next page, which GitLab always sends. */
const unannouncedPages: readonly UnannouncedPage[] = [
  {
    title: "takes no pipeline list without the header of the next page",
    resource: "pipelines page 1",
    /** Hold every listed pipeline. */
    held: function pipelines(world) {
      return world.listed;
    },
    part: pipelinesPart,
  },
  {
    title: "takes no job list without the header of the next page",
    resource: "jobs 1001 page 1",
    /** Hold every job of the first pipeline. */
    held: function jobs(world) {
      return present(world.jobs.get(1001), "jobs");
    },
    part: jobsPart,
  },
  {
    title: "takes no file list without the header of the next page",
    resource: "files page 1",
    /** Hold every file. */
    held: function files(world) {
      return world.files;
    },
    part: filesPart,
  },
];

/** Build the scenario of one page without the header. */
function requiresNextHeader({ resource, held, part }: UnannouncedPage) {
  /** Answer with a page that is sound apart from the header. */
  return Effect.fn(function* unannounced(setting: Setting) {
    const { world } = setting;

    const items = held(world);

    world.broken.set(
      resource,
      success(items, {
        "x-total": String(items.length),
      }),
    );

    const record = yield* collect(setting);

    expect(part(record)).toEqual(["unavailable", "invalid", 0]);

    expect(verdict(record).status).not.toBe("passed");
  });
}

for (const row of unannouncedPages) {
  it.effect(row.title, onWorld(requiresNextHeader(row)));
}

/** Return the record when a rate limit ends the second look, although the target moved. */
const keepsRateLimitedRecord = Effect.fn(function* (setting: Setting) {
  const { world, servers } = setting;

  /** Give the target branch a new tip. */
  function moveTarget() {
    world.targetTip = commits.movedTip;
  }

  /** Ask for fewer requests. */
  function limitPipelines() {
    world.broken.set("pipelines page 1", throttled());
  }

  beforeSecondLook(world, "branch", moveTarget);

  beforeSecondLook(world, "pipelines page 1", limitPipelines);

  const record = yield* collect(setting);

  expect(extentOf(record.files)).toEqual(["unavailable", "changed", 0]);

  expect(attemptsOf(world)).toBe(1);

  const last = present(servers.second.requests().at(-1), "request");

  expect(last.path).toContain("/merge_requests/7/pipelines?");

  expect(verdict(record).status).not.toBe("passed");
});

it.effect("collects no second time after a rate limit", onWorld(keepsRateLimitedRecord));

/** Describe the moment at which the account loses its access to every project. */
type LateLoss = {
  /** Title of the test. */
  readonly title: string;
  /** Optionally change the sound world before the collection. */
  readonly arrange?: (world: World) => void;
  /** Resource before whose read the access ends. */
  readonly resource: string;
  /** Number of that read. */
  readonly arrival: number;
  /** Read the coverage of the refused part. */
  readonly coverageOf: (record: ChangeInspection) => string | undefined;
};

/** List a loss before the second look at the pipelines and one before a log. */
const lateLosses: readonly LateLoss[] = [
  {
    title: "keeps the record when access ends before the second look at the pipelines",
    resource: "pipelines page 1",
    arrival: 2,
    /** Read the coverage of the pipelines. */
    coverageOf: function ofPipelines(record) {
      return record.pipelines?.coverage;
    },
  },
  {
    title: "keeps the record when access ends before the log of a failed job",
    arrange: failRequiredJob,
    resource: "log 5001",
    arrival: 1,
    /** Read the coverage of the excerpt. */
    coverageOf: function ofExcerpt(record) {
      return jobOf(record, "1001", "5001").excerpt?.coverage;
    },
  },
];

/** Build the scenario of one late loss of access. */
function keepsPartialRecord({ arrange, resource, arrival, coverageOf }: LateLoss) {
  /** Hide every project at the given read. */
  return Effect.fn(function* lateLoss(setting: Setting) {
    const { world } = setting;

    arrange?.(world);

    /** Hide every project. */
    function hide() {
      world.hidden = true;
    }

    changeBeforeRead(world, resource, arrival, hide);

    const record = yield* collect(setting);

    expect(world.hidden).toBe(true);

    expect(coverageOf(record)).not.toBe("complete");

    expect(verdict(record).status).not.toBe("passed");
  });
}

for (const row of lateLosses) {
  it.effect(row.title, onWorld(keepsPartialRecord(row)));
}

/** Name what happened to each of four files. */
const namesFileChanges = Effect.fn(function* (setting: Setting) {
  const added = addedFile("notes/added.txt");

  const deleted: WireFile = {
    ...addedFile("notes/gone.txt"),
    new_file: false,
    deleted_file: true,
  };

  const renamed: WireFile = {
    ...addedFile("notes/after.txt"),
    old_path: "notes/before.txt",
    new_file: false,
    renamed_file: true,
  };

  const modified: WireFile = {
    ...addedFile("notes/kept.txt"),
    new_file: false,
  };

  setting.world.files = [added, deleted, renamed, modified];

  const record = yield* collect(setting);

  const files = present(record.files, "files");

  /** Pair the path of a file with what happened to it. */
  function changeOf({ path, change, previousPath }: (typeof files.items)[number]) {
    return [path, change, previousPath];
  }

  expect(files.items.map(changeOf)).toEqual([
    ["notes/added.txt", "added", null],
    ["notes/gone.txt", "removed", null],
    ["notes/after.txt", "renamed", "notes/before.txt"],
    ["notes/kept.txt", "modified", null],
  ]);
});

it.effect("names whether a file was added, removed, renamed or edited", onWorld(namesFileChanges));

/** Describe a refused page of files. */
type RefusedPage = {
  /** Title of the test. */
  readonly title: string;
  /** Resource of the page. */
  readonly resource: string;
  /** Expected extent of the files. */
  readonly expected: ReturnType<typeof extentOf>;
};

/** List a refusal of the first and of the second page. */
const refusedPages: readonly RefusedPage[] = [
  {
    title: "marks files as forbidden when their first page is refused",
    resource: "files page 1",
    expected: ["forbidden", "refused", 0],
  },
  {
    title: "marks files as truncated when their second page is refused",
    resource: "files page 2",
    expected: ["truncated", "refused", 20],
  },
];

/** Build the scenario of one refused page of files. */
function keepsRefusedPage({ resource, expected }: RefusedPage) {
  /** Refuse one of two pages. */
  return Effect.fn(function* refusedPage(setting: Setting) {
    const { world } = setting;

    world.files = addedFiles("notes", 21);

    world.broken.set(resource, forbidden());

    const record = yield* collect(setting);

    expect(extentOf(record.files)).toEqual(expected);

    expect(verdict(record).status).not.toBe("passed");
  });
}

for (const row of refusedPages) {
  it.effect(row.title, onWorld(keepsRefusedPage(row)));
}

/** Report an unknown comparison base for a merge request without compared commits. */
const reportsUnknownBase = Effect.fn(function* (setting: Setting) {
  setting.world.hidesDiffRefs = true;

  const record = yield* collect(setting);

  expect(record.candidate).toMatchObject({
    targetTip: commits.targetTip,
    comparisonBase: null,
  });

  expect(extentOf(record.files)).toEqual(["complete", undefined, 2]);

  expect(outcome(verdict(record))).toEqual(passed);
});

it.effect("names no comparison base without compared commits", onWorld(reportsUnknownBase));

/** Count added and removed lines, also those that look like a file header. */
const countsChangedLines = Effect.fn(function* (setting: Setting) {
  const lines = [
    "@@ -1,3 +1,3 @@",
    " kept",
    "--- an old option",
    "+++counter;",
    "+one more line",
    "\\ No newline at end of file",
  ];

  const edited: WireFile = {
    ...addedFile("notes/edited.txt"),
    new_file: false,
    diff: `${lines.join("\n")}\n`,
  };

  const large: WireFile = {
    ...addedFile("notes/large.txt"),
    too_large: true,
    diff: "",
  };

  setting.world.files = [edited, large];

  const record = yield* collect(setting);

  const files = present(record.files, "files");

  /** Pair the path of a file with its counts. */
  function countsOf({ path, additions, deletions }: (typeof files.items)[number]) {
    return [path, additions, deletions];
  }

  expect(files.items.map(countsOf)).toEqual([
    ["notes/edited.txt", 2, 1],
    ["notes/large.txt", undefined, undefined],
  ]);
});

it.effect("counts lines that look like a file header", onWorld(countsChangedLines));

/** Describe the results of the children that two attempts of a trigger job started. */
type TriggerRetry = {
  /** Title of the test. */
  readonly title: string;
  /** State of the job behind the earlier attempt. */
  readonly earlier: string;
  /** State of the job behind the later attempt. */
  readonly later: string;
  /** Expected judgement. */
  readonly expected: ReturnType<typeof outcome>;
};

/** List a retried trigger job in both orders of results. */
const triggerRetries: readonly TriggerRetry[] = [
  {
    title: "fails the child of the retried trigger job despite an older success",
    earlier: "success",
    later: "failed",
    expected: stopped("failed"),
  },
  {
    title: "passes the child of the retried trigger job despite an older failure",
    earlier: "failed",
    later: "success",
    expected: passed,
  },
];

/** List the trigger jobs of the first pipeline with their marks, in a stable order. */
function triggerMarksOf(record: ChangeInspection) {
  return pipelineOf(record, "1001").triggers.items.map(idAndMarkOf).toSorted();
}

/** Build the scenario of one retried trigger job. */
function keepsNewestChild({ earlier, later, expected }: TriggerRetry) {
  /** Judge the child of the later attempt. */
  return Effect.fn(function* retriedTrigger(setting: Setting) {
    const { world } = setting;

    const parent = firstListed(world);

    const older = childPipeline(world.origin, 1002);

    const newer = childPipeline(world.origin, 1003);

    world.started = [older, newer];

    world.jobs.set(1002, [
      job(older, 5004, "nested", {
        status: earlier,
      }),
    ]);

    world.jobs.set(1003, [
      job(newer, 5006, "nested", {
        status: later,
      }),
    ]);

    world.triggers.set(1001, [trigger(parent, 5003, older), trigger(parent, 5011, newer)]);

    const record = yield* collect(setting);

    expect(triggerMarksOf(record)).toEqual([
      ["5003", true],
      ["5011", false],
    ]);

    expect(outcome(verdict(record, nestedJob))).toEqual(expected);
  });
}

for (const row of triggerRetries) {
  it.effect(row.title, onWorld(keepsNewestChild(row)));
}

/** Read the pipeline of a fork below the fork and name it as the producer. */
const readsSourceProject = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const forked = pipeline(world.origin, 1001, {
    project_id: 202,
  });

  world.sourceProjectId = 202;

  world.listed = [forked];

  world.started = [];

  world.jobs.set(1001, [job(forked, 5001, "required")]);

  world.triggers.set(1001, []);

  const record = yield* collect(setting);

  expectPipelineAskedBelow(projectRequests(setting), 1001, `${projectsRoot(setting)}/202`);

  expect(extentOf(pipelineOf(record, "1001").jobs)).toEqual(["complete", undefined, 1]);

  expect(outcome(verdict(record))).toEqual(stopped("wrongProducer"));

  const ofFork: RequiredCheck = {
    ...requiredJob,
    projectId: "202",
  };

  expect(outcome(verdict(record, ofFork))).toEqual(passed);
});

it.effect("accepts a pipeline of the source project only by name", onWorld(readsSourceProject));

/** Require no link for the two malformed addresses and one for the sound job. */
function expectOnlySoundLink(record: ChangeInspection) {
  expect(pipelineOf(record, "1001").link).toBeUndefined();

  expect(jobOf(record, "1001", "5001").link).toBeUndefined();

  expect(jobOf(record, "1001", "5002").link).toBeDefined();
}

/** Omit a link that is no address and keep the part complete. */
const dropsMalformedLink = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const sound = firstListed(world);

  const malformed = "not an address";

  world.listed = [
    {
      ...sound,
      web_url: malformed,
    },
  ];

  world.jobs.set(1001, [
    job(sound, 5001, "required", {
      web_url: malformed,
    }),
    job(sound, 5002, "optional"),
  ]);

  const record = yield* collect(setting);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 2]);

  expect(extentOf(pipelineOf(record, "1001").jobs)).toEqual(["complete", undefined, 2]);

  expectOnlySoundLink(record);
});

it.effect("omits a link that is no address", onWorld(dropsMalformedLink));

/** Refuse a redirected job list without sending anything to its address. */
const keepsJobsOnHost = Effect.fn(function* (setting: Setting) {
  const { world, servers } = setting;

  const sound = yield* collect(setting);

  world.broken.set("jobs 1001 page 1", redirect(`${servers.unapproved.origin}/stored-jobs`));

  const record = yield* collect(setting);

  expect(jobsPart(sound)).toEqual(["complete", undefined, 2]);

  expect(pipelineOf(record, "1001").jobs.coverage).not.toBe("complete");

  expect(servers.unapproved.requests()).toEqual([]);
});

it.effect("follows no redirect of a job list to another address", onWorld(keepsJobsOnHost));

/** Describe a list of pipeline 1001 that holds a job of another pipeline. */
type StrayJob = {
  /** Title of the test. */
  readonly title: string;
  /** Put the job of the other pipeline into the list. */
  readonly plant: (world: World, other: WirePipeline) => void;
  /** Read the extent of the list. */
  readonly part: ReadPart;
  /** Requirement that depends on the list. */
  readonly check: RequiredCheck;
};

/** List a stray job and a stray trigger job. */
const strayJobs: readonly StrayJob[] = [
  {
    title: "takes no job list that holds a job of another pipeline",
    /** List the required job of the other pipeline. */
    plant: function plantJob(world, other) {
      world.jobs.set(1001, [job(other, 5001, "required")]);
    },
    part: jobsPart,
    check: requiredJob,
  },
  {
    title: "takes no trigger job list that holds a job of another pipeline",
    /** List the trigger job of the other pipeline, which started the sound child. */
    plant: function plantTrigger(world, other) {
      const child = present(world.started[0], "child pipeline");

      world.triggers.set(1001, [trigger(other, 5003, child)]);
    },
    part: triggersPart,
    check: nestedJob,
  },
  {
    title: "takes no job list that holds a job of the same number in another project",
    /** List a job whose pipeline differs in its project alone. */
    plant: function plantOtherProject(world) {
      const elsewhere = pipeline(world.origin, 1001, {
        project_id: 555,
      });

      world.jobs.set(1001, [job(elsewhere, 5001, "required")]);
    },
    part: jobsPart,
    check: requiredJob,
  },
  {
    title: "takes no job list that holds a job of another commit",
    /** List a job whose pipeline differs in its commit alone. */
    plant: function plantOtherCommit(world) {
      const earlier = olderPipeline(world.origin, 1001);

      world.jobs.set(1001, [job(earlier, 5001, "required")]);
    },
    part: jobsPart,
    check: requiredJob,
  },
];

/** Build the scenario of one stray job. */
function rejectsStrayJob({ plant, part, check }: StrayJob) {
  /** Judge the list with the job of another pipeline. */
  return Effect.fn(function* stray(setting: Setting) {
    const { world } = setting;

    plant(world, pipeline(world.origin, 999));

    const record = yield* collect(setting);

    expect(part(record)).toEqual(["unavailable", "invalid", 0]);

    expect(outcome(verdict(record, check))).toEqual(stopped("incompleteCoverage"));
  });
}

for (const row of strayJobs) {
  it.effect(row.title, onWorld(rejectsStrayJob(row)));
}

/** Describe an answer about another pipeline than the started one. */
type OtherPipeline = {
  /** Title of the test. */
  readonly title: string;
  /** Difference from the started pipeline. */
  readonly changes: Partial<WirePipeline>;
};

/** List an answer of another commit and one under another ID. */
const otherPipelines: readonly OtherPipeline[] = [
  {
    title: "records no started pipeline whose read answers for another commit",
    changes: {
      sha: commits.previousHead,
    },
  },
  {
    title: "records no started pipeline whose read answers under another ID",
    changes: {
      id: 1004,
    },
  },
];

/** Build the scenario of one answer about another pipeline. */
function rejectsOtherPipeline({ changes }: OtherPipeline) {
  /** Answer the read of the started pipeline with the other one. */
  return Effect.fn(function* otherAnswer(setting: Setting) {
    const { world } = setting;

    const other = childPipeline(world.origin, 1002, changes);

    world.broken.set("pipeline 1002", success(other));

    const record = yield* collect(setting);

    expect(extentOf(record.pipelines)).toEqual(["truncated", "invalid", 1]);

    expect(idsOf(record.pipelines?.items)).toEqual(["1001"]);

    expect(outcome(verdict(record, nestedJob))).toEqual(stopped("incompleteCoverage"));
  });
}

for (const row of otherPipelines) {
  it.effect(row.title, onWorld(rejectsOtherPipeline(row)));
}

/** Describe a started pipeline whose read fails. */
type LostPipeline = {
  /** Title of the test. */
  readonly title: string;
  /** Build the failing answer. */
  readonly fault: () => Answer;
  /** Expected extent of the pipelines. */
  readonly expected: ReturnType<typeof extentOf>;
};

/** List a failure and a refusal of the read. */
const lostPipelines: readonly LostPipeline[] = [
  {
    title: "leaves a gap for a started pipeline whose read fails",
    fault: serverError,
    expected: ["truncated", undefined, 1],
  },
  {
    title: "leaves a gap for a started pipeline whose read is forbidden",
    fault: forbidden,
    expected: ["truncated", "refused", 1],
  },
];

/** Build the scenario of one lost pipeline. */
function marksLostPipeline({ fault, expected }: LostPipeline) {
  /** Fail the read and judge the job behind the trigger job. */
  return Effect.fn(function* lostPipeline(setting: Setting) {
    setting.world.broken.set("pipeline 1002", fault());

    const record = yield* collect(setting);

    expect(pipelineOf(record, "1001").triggers.items).toMatchObject([
      {
        downstream: {
          pipelineId: "1002",
        },
      },
    ]);

    expect(extentOf(record.pipelines)).toEqual(expected);

    expect(outcome(verdict(record, nestedJob))).toEqual(stopped("incompleteCoverage"));
  });
}

for (const row of lostPipelines) {
  it.effect(row.title, onWorld(marksLostPipeline(row)));
}

/** Ask for no file of a version that names another head than the merge request. */
const rejectsOtherVersion = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  world.versionHead = commits.movedHead;

  const record = yield* collect(setting);

  expectListsDiscarded(record);

  expect(world.arrivals.get("files page 1")).toBeUndefined();

  expect(record.candidate).toMatchObject({
    targetTip: null,
    comparisonBase: null,
  });

  expect(verdict(record).status).not.toBe("passed");
});

it.effect("takes no version of another head", onWorld(rejectsOtherVersion));

/** Collect again for a version that names another head only at first. */
const takesSoundVersion = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  world.versionHead = commits.movedHead;

  /** Let the version name the head of the merge request. */
  function catchUp() {
    world.versionHead = null;
  }

  changeBeforeRead(world, "versions", 2, catchUp);

  const record = yield* collect(setting);

  // The torn attempt reads no files. The second attempt reads the version once in each look.
  expect(world.arrivals.get("versions")).toBe(3);

  expect(extentOf(record.files)).toEqual(["complete", undefined, 2]);

  expect(extentOf(record.pipelines)).toEqual(["complete", undefined, 2]);

  expect(outcome(verdict(record))).toEqual(passed);
});

it.effect("collects again for a version that catches up", onWorld(takesSoundVersion));

/** Answer with the only page of a list that holds one item of a total of two. */
function oneOfTwo(item: unknown): Answer {
  return success([item], {
    "x-next-page": "",
    "x-total": "2",
  });
}

/** Describe a list that names a higher total than it holds. */
type ShortList = {
  /** Title of the test. */
  readonly title: string;
  /** Resource of the list. */
  readonly resource: string;
  /** Select the only item that the list holds. */
  readonly held: (world: World) => unknown;
  /** Read the part of the record that the list fills. */
  readonly part: ReadPart;
};

/** List the pipelines and the jobs with one missing item. */
const shortLists: readonly ShortList[] = [
  {
    title: "does not call a pipeline list below its total complete",
    resource: "pipelines page 1",
    held: firstListed,
    part: pipelinesPart,
  },
  {
    title: "does not call a job list below its total complete",
    resource: "jobs 1001 page 1",
    /** Hold the first job. */
    held: function firstJob(world) {
      return present(world.jobs.get(1001)?.[0], "job");
    },
    part: jobsPart,
  },
];

/** Build the scenario of one short list. */
function doubtsShortList({ resource, held, part }: ShortList) {
  /** Answer with fewer items than the total. */
  return Effect.fn(function* shortList(setting: Setting) {
    const { world } = setting;

    world.broken.set(resource, oneOfTwo(held(world)));

    const record = yield* collect(setting);

    expect(part(record)?.slice(0, 2)).toEqual(["truncated", "count"]);

    expect(outcome(verdict(record))).toEqual(stopped("incompleteCoverage"));
  });
}

for (const row of shortLists) {
  it.effect(row.title, onWorld(doubtsShortList(row)));
}

/** Record a pipeline of an older commit without asking for its jobs. */
const leavesOlderJobsUnread = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const older = olderPipeline(world.origin, 1000);

  world.listed = [...world.listed, older];

  world.jobs.set(1000, [job(older, 5007, "required")]);

  const record = yield* collect(setting);

  const holder = pipelineOf(record, "1000");

  expect(world.arrivals.get("jobs 1000 page 1")).toBeUndefined();

  expect(world.arrivals.get("triggers 1000 page 1")).toBeUndefined();

  expect(extentOf(holder.jobs)).toEqual(["unavailable", undefined, 0]);

  expect(extentOf(holder.triggers)).toEqual(["unavailable", undefined, 0]);
});

it.effect("asks for no jobs of an older commit", onWorld(leavesOlderJobsUnread));

/** List a pipeline of the head without asking the unnamed project that ran it. */
const leavesListedForeignPipeline = Effect.fn(function* (setting: Setting) {
  const { world, servers } = setting;

  const foreign = pipeline(world.origin, 2001, {
    project_id: 555,
  });

  world.listed = [...world.listed, foreign];

  world.jobs.set(2001, [job(foreign, 5009, "required")]);

  const record = yield* collect(setting);

  expect(servers.second.requests().filter(asksForeignProject)).toEqual([]);

  expect(idsOf(record.pipelines?.items)).toEqual(["1001", "1002", "2001"]);
});

it.effect("asks no unnamed project about a listed pipeline", onWorld(leavesListedForeignPipeline));

/** Read a pipeline once that the trigger job of its own child names. */
const followsNoKnownPipeline = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  const child = present(world.started[0], "child pipeline");

  world.triggers.set(1002, [trigger(child, 5010, parent)]);

  const record = yield* collect(setting);

  expect(idsOf(record.pipelines?.items)).toEqual(["1001", "1002"]);

  // One read belongs to the first look and one to the second.
  expect(world.arrivals.get("jobs 1001 page 1")).toBe(2);
});

it.effect("follows no pipeline that was already read", onWorld(followsNoKnownPipeline));

/** Detect the address of a log. */
function isLogAddress(address: string) {
  return address.endsWith("/trace");
}

/** Ask the project that ran a failed job for its log. */
const asksLogOfProducer = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const child = pipeline(world.origin, 2001, {
    project_id: 202,
    sha: commits.previousHead,
    source: "pipeline",
  });

  world.started = [child];

  world.jobs.set(2001, [failedJob(child, 5009, "nested")]);

  pointTrigger(world, child);

  yield* collect(setting, {
    projects: ["202"],
  });

  // The counter of the world does not tell the projects apart, so the addresses must.
  expect(projectRequests(setting).filter(isLogAddress)).toEqual([
    `${projectsRoot(setting)}/202/jobs/5009/trace`,
  ]);
});

it.effect("asks a log of the project that ran the job", onWorld(asksLogOfProducer));

/** Read no further log after the host asks for fewer requests. */
const stopsLogsAtRateLimit = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  world.jobs.set(1001, [failedJob(parent, 5001, "required"), failedJob(parent, 5002, "optional")]);

  world.logs.set(5001, throttled());

  const record = yield* collect(setting);

  const excerpt = present(jobOf(record, "1001", "5002").excerpt, "excerpt");

  expect(logsAsked(world)).toEqual(["log 5001"]);

  expect(excerpt.coverage).not.toBe("complete");

  expect(excerpt.reason).toBe("rateLimited");
});

it.effect("reads no log after a rate limit", onWorld(stopsLogsAtRateLimit));

/** Collect the record of one edited file with the given changed lines. */
function collectEdit(setting: Setting, diff: string) {
  setting.world.files = [
    {
      ...addedFile("notes/edited.txt"),
      new_file: false,
      diff,
    },
  ];

  return collect(setting);
}

/** Read the digest of the first file of a record. */
function fileDigestOf(record: ChangeInspection) {
  return present(record.files?.items[0], "file").citation.digest;
}

/** Keep the changed lines out of the digest and out of the record. */
const digestsNoLines = Effect.fn(function* (setting: Setting) {
  const first = yield* collectEdit(setting, "@@ -1 +1 @@\n-SAMPLE-LINE one\n+SAMPLE-LINE two\n");

  const second = yield* collectEdit(
    setting,
    "@@ -1 +1 @@\n-SAMPLE-LINE three\n+SAMPLE-LINE four\n",
  );

  expect(fileDigestOf(second)).toBe(fileDigestOf(first));

  expect(JSON.stringify([first, second])).not.toContain("SAMPLE-LINE");
});

it.effect("leaves the changed lines out of the digest of a file", onWorld(digestsNoLines));

/** Retry the trigger job between the two looks, where the job of its new child fails. */
const showsRetriedTrigger = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const parent = firstListed(world);

  const child = present(world.started[0], "child pipeline");

  const newer = childPipeline(world.origin, 1003);

  /** Start another child behind a later attempt of the trigger job. */
  function retryTrigger() {
    world.started = [...world.started, newer];

    world.jobs.set(1003, [failedJob(newer, 5006, "nested")]);

    world.triggers.set(1001, [trigger(parent, 5003, child), trigger(parent, 5011, newer)]);
  }

  beforeSecondLook(world, "triggers 1001 page 1", retryTrigger);

  const record = yield* collect(setting);

  expect(attemptsOf(world)).toBe(2);

  expect(outcome(verdict(record, nestedJob))).toEqual(stopped("failed"));
});

it.effect("shows a trigger job retried between the two looks", onWorld(showsRetriedTrigger));

/** Give the trigger job its started pipeline between the two looks. */
const showsLateChild = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const child = present(world.started[0], "child pipeline");

  pointTrigger(world, null);

  /** Name the started pipeline at the same trigger job. */
  function nameChild() {
    pointTrigger(world, child);
  }

  beforeSecondLook(world, "triggers 1001 page 1", nameChild);

  const record = yield* collect(setting);

  expect(attemptsOf(world)).toBe(2);

  expect(outcome(verdict(record, nestedJob))).toEqual(passed);
});

it.effect("collects again for a child that is named late", onWorld(showsLateChild));

/** Take another target branch whose tip is the same commit. */
const takesNewTargetBranch = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  /** Aim the merge request at the other branch. */
  function retarget() {
    world.targetBranch = "release";
  }

  changeBeforeRead(world, "jobs 1001 page 1", 1, retarget);

  const record = yield* collect(setting);

  expect(attemptsOf(world)).toBe(2);

  expect(record.candidate).toMatchObject({
    targetBranch: "release",
    targetTip: commits.targetTip,
  });
});

it.effect("collects again for another target branch", onWorld(takesNewTargetBranch));

/** Name no target branch when the change gets another one during both attempts. */
const dropsRestlessBranch = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  /** Aim the merge request at the other branch. */
  function retarget() {
    world.targetBranch = "release";
  }

  /** Aim the merge request at the first branch again. */
  function returnTarget() {
    world.targetBranch = "main";
  }

  // The jobs are read after the merge request, so only the next look at it sees each change. The
  // third read of the jobs belongs to the first look of the second attempt.
  changeBeforeRead(world, "jobs 1001 page 1", 1, retarget);

  changeBeforeRead(world, "jobs 1001 page 1", 3, returnTarget);

  const record = yield* collect(setting);

  expect(attemptsOf(world)).toBe(2);

  expect(record.candidate).toMatchObject({
    targetBranch: null,
    targetTip: null,
  });

  expect(verdict(record).status).not.toBe("passed");
});

it.effect("names no target branch that keeps changing", onWorld(dropsRestlessBranch));

/** Name a time of comparison that lies before the second look. */
const timesComparisonFirst = Effect.fn(function* (setting: Setting) {
  const { world } = setting;

  const delay = {
    millis: 0,
  };

  /** Let the time pass while the second look runs. */
  function passTime() {
    delay.millis = 10_000;
  }

  beforeSecondLook(world, "jobs 1001 page 1", passTime);

  const record = yield* collectDelayed(setting, delay);

  const comparedAt = present(record.comparedAt, "time of the comparison");

  expect(record.observedAt - comparedAt).toBeGreaterThanOrEqual(10_000);
});

it.effect("takes the time of comparison before the second look", onWorld(timesComparisonFirst));
