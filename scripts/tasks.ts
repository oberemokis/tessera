import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { deepStrictEqual } from "node:assert";
import { availableParallelism } from "node:os";
import { Schema as S } from "effect";
import { sha256 } from "../digest.ts";
import { queueRequest } from "./parallel-selection.ts";
import {
  Backlog,
  Issue,
  IssueMap,
  Task,
  Reports,
  resolveReport,
  nextTask,
  validate,
  contractText,
} from "./task-contract.ts";

const directory = "docs/tasks/";

const options = {
  onExcessProperty: "error",
} as const;

const { schema, definitions } = S.toJsonSchemaDocument(Task);

/** Publish the task contract as a closed JSON Schema document. */
const document = {
  /** Identify the JSON Schema dialect used by the task checker. */
  $schema: "https://json-schema.org/draft/2020-12/schema",
  /** Expose the generated constraints for a single task. */
  ...schema,
  /** Reject unrecognized task properties. */
  additionalProperties: false,
  /** Resolve nested contract references against the generated definitions. */
  $defs: definitions,
};

/** The current repository's task contracts, in the order used to select work. */
type Tasks = typeof Backlog.Type.tasks;

/** One page of issues with enough metadata to reject truncated dependencies. */
const IssuePage = S.Struct({
  /** GraphQL payload after a successful query. */
  data: S.Struct({
    /** Tessera issue tracker selected by owner and repository name. */
    repository: S.Struct({
      /** One cursor page of issues. */
      issues: S.Struct({
        /** Issue bodies, states, labels and direct dependencies. */
        nodes: S.Array(Issue),
      }),
    }),
  }),
});

/** Check the shape of every issue page before reconciling tasks. */
const decodePages = S.decodeUnknownSync(S.Array(IssuePage));

/** Validate published reports using the contract reader's parse options. */
const decodeReports = S.decodeUnknownSync(Reports, options);

/** Read a contract file without normalizing the source text. */
function read(path: string) {
  return readFileSync(directory + path, "utf8");
}

/** Extract just the issue records, preserving GitHub's page order. */
function pageIssues(page: typeof IssuePage.Type) {
  return page.data.repository.issues.nodes;
}

/** Fetch all issue pages in one invocation, propagating authentication and network failures. */
function requestPages() {
  const query = `query($endCursor:String){
    repository(owner:"oberemokis",name:"tessera"){
      issues(first:50, after:$endCursor){
        pageInfo{hasNextPage endCursor}
        nodes{number state body milestone{number} labels(first:50){nodes{name} pageInfo{hasNextPage}}
          blockedBy(first:100){nodes{number} pageInfo{hasNextPage}}
          subIssues(first:100){nodes{number} pageInfo{hasNextPage}}}
      }
    }
  }`;

  return execFileSync("gh", ["api", "graphql", "--paginate", "--slurp", "-f", `query=${query}`], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

/** Validate every page before passing any live issues to the planner. */
function github() {
  const pages = decodePages(JSON.parse(requestPages()));

  return pages.flatMap(pageIssues);
}

/** Return a draft ID only after the complete task passes strict decoding. */
function draftId(path?: string) {
  if (!path) {
    throw Error("Expected draft path");
  }

  return S.decodeUnknownSync(Task, options)(JSON.parse(readFileSync(path, "utf8"))).id;
}

/** Even a partial completion claim requires a resolvable local report. */
function claimsEvidence(task: typeof Task.Type) {
  return task.completion_report || task.evidence.length || task.verified_revision;
}

/** Check the issue map and digest before trusting any task's evidence. */
function validateLocal(tasks: Tasks, digest: string) {
  const map = S.decodeUnknownSync(IssueMap, options)(JSON.parse(read("github-issues.json")));

  deepStrictEqual(JSON.parse(read("task.schema.json")), document);

  deepStrictEqual(digest, map.contract_sha256);

  validate(tasks, map);

  const reports = decodeReports(JSON.parse(readFileSync("docs/reports.json", "utf8")));

  for (const task of tasks) {
    if (claimsEvidence(task)) {
      resolveReport(task, reports);
    }
  }

  return {
    map,
    reports,
  };
}

/** Read the reports reachable from the fetched main branch, even with local edits. */
function publishedReports() {
  const output = execFileSync("git", ["show", "origin/main:docs/reports.json"], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });

  return decodeReports(JSON.parse(output));
}

/** Look up the issue number before deciding whether a claim needs published proof. */
function publicationCheck(map: typeof IssueMap.Type, live: readonly (typeof Issue.Type)[]) {
  /** An open claim may still have a local evidence commit waiting for publication. */
  function needsProof(task: typeof Task.Type) {
    /** Match the issue mapping by its stable task ID. */
    function forTask(entry: (typeof map.issues)[number]) {
      return entry.id === task.id;
    }

    /** Find the entry mapped to the requested task. */
    function matchingIssue() {
      return map.issues.find(forTask);
    }

    const number = matchingIssue()?.number;

    /** Only the mapped issue can establish that this task is closed. */
    function closed(issue: typeof Issue.Type) {
      return issue.number === number && issue.state === "CLOSED";
    }

    return task.completion_report && live.some(closed);
  }

  return needsProof;
}

/** Reject a closed claim whose revision or exact report is missing from origin/main. */
function checkPublication(
  tasks: Tasks,
  map: typeof IssueMap.Type,
  reports: typeof Reports.Type,
  live: readonly (typeof Issue.Type)[],
) {
  const published = publishedReports();

  const needsProof = publicationCheck(map, live);

  for (const task of tasks) {
    if (!needsProof(task)) {
      continue;
    }

    if (!task.verified_revision) {
      throw Error(task.id);
    }

    execFileSync("git", ["merge-base", "--is-ancestor", task.verified_revision, "origin/main"]);

    deepStrictEqual(resolveReport(task, published), resolveReport(task, reports));
  }
}

/** Include every acceptance criterion, including those of proposals. */
function acceptanceIds(task: typeof Task.Type) {
  return task.acceptance_ids;
}

/** Describe the validated backlog without contacting GitHub. */
function inventory(tasks: Tasks) {
  return {
    tasks: tasks.length,
    criteria: tasks.flatMap(acceptanceIds).length,
  };
}

/** Report a next task only after checking closed tasks against their published evidence. */
function verifiedNext(tasks: Tasks, map: typeof IssueMap.Type, reports: typeof Reports.Type) {
  const { matches, parallel } = queueRequest(process.argv.slice(3), map, availableParallelism());

  const live = github();

  const next = nextTask(tasks, map, live, matches, parallel);

  checkPublication(tasks, map, reports, live);

  return next;
}

/** Validate local references before any command that can contact GitHub. */
function validateCommand(command: string, tasks: Tasks, digest: string) {
  const { map, reports } = validateLocal(tasks, digest);

  if (command === "check") {
    return inventory(tasks);
  }

  if (command !== "next") {
    throw Error("Expected check, next, draft or schema");
  }

  return verifiedNext(tasks, map, reports);
}

/** Read only the inputs required by the requested command. */
function main() {
  const command = process.argv[2] ?? "check";

  if (command === "schema") {
    return document;
  }

  if (command === "draft") {
    return draftId(process.argv[3]);
  }

  const source = S.decodeUnknownSync(Backlog, options)(JSON.parse(read("backlog.json")));

  const { tasks } = source;

  const digest = sha256(contractText(source));

  if (command === "digest") {
    return digest;
  }

  return validateCommand(command, tasks, digest);
}

console.log(JSON.stringify(main(), null, 2));
