import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deepStrictEqual } from "node:assert";
import { Schema as S } from "effect";
import { queueFilter } from "./task-selection.ts";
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
const read = (path: string) => readFileSync(directory + path, "utf8");
const options = { onExcessProperty: "error" } as const;

const { schema, definitions } = S.toJsonSchemaDocument(Task);
const document = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...schema,
  additionalProperties: false,
  $defs: definitions,
};

function github() {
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

  const result = execFileSync(
    "gh",
    ["api", "graphql", "--paginate", "--slurp", "-f", `query=${query}`],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );

  const pages = S.decodeUnknownSync(
    S.Array(
      S.Struct({
        data: S.Struct({
          repository: S.Struct({
            issues: S.Struct({ nodes: S.Array(Issue) }),
          }),
        }),
      }),
    ),
  )(JSON.parse(result));

  return pages.flatMap((p) => p.data.repository.issues.nodes);
}

function draftId() {
  const path = process.argv[3];
  if (!path) throw Error("Expected draft path");

  return S.decodeUnknownSync(Task, options)(JSON.parse(readFileSync(path, "utf8"))).id;
}

const decodeReports = S.decodeUnknownSync(Reports, options);

function validateLocal(tasks: typeof Backlog.Type.tasks, digest: string) {
  const map = S.decodeUnknownSync(IssueMap, options)(JSON.parse(read("github-issues.json")));

  deepStrictEqual(JSON.parse(read("task.schema.json")), document);
  deepStrictEqual(digest, map.contract_sha256);
  validate(tasks, map);

  const reports = decodeReports(JSON.parse(readFileSync("docs/reports.json", "utf8")));

  for (const task of tasks) {
    if (task.completion_report || task.evidence.length || task.verified_revision)
      resolveReport(task, reports);
  }

  return { map, reports };
}

function checkPublication(
  tasks: typeof Backlog.Type.tasks,
  map: typeof IssueMap.Type,
  reports: typeof Reports.Type,
  live: readonly (typeof Issue.Type)[],
) {
  const published = decodeReports(
    JSON.parse(
      execFileSync("git", ["show", "origin/main:docs/reports.json"], {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      }),
    ),
  );

  for (const task of tasks) {
    const number = map.issues.find((i) => i.id === task.id)?.number;

    // An open claim may have a local evidence commit waiting for publication.
    if (!task.completion_report || !live.some((i) => i.number === number && i.state === "CLOSED"))
      continue;

    if (!task.verified_revision) throw Error(task.id);

    execFileSync("git", ["merge-base", "--is-ancestor", task.verified_revision, "origin/main"]);
    deepStrictEqual(resolveReport(task, published), resolveReport(task, reports));
  }
}

function main() {
  const command = process.argv[2] ?? "check";

  if (command === "schema") return document;
  if (command === "draft") return draftId();

  const raw = read("backlog.json");
  const source = S.decodeUnknownSync(Backlog, options)(JSON.parse(raw));
  const { tasks } = source;
  const digest = createHash("sha256").update(contractText(source)).digest("hex");

  if (command === "digest") return digest;

  const { map, reports } = validateLocal(tasks, digest);

  if (command === "check")
    return { tasks: tasks.length, criteria: tasks.flatMap((t) => t.acceptance_ids).length };

  if (command !== "next") throw Error("Expected check, next, draft or schema");

  const matches = queueFilter(process.argv.slice(3), map);

  const live = github();

  const next = nextTask(tasks, map, live, matches);

  checkPublication(tasks, map, reports, live);

  return next;
}

console.log(JSON.stringify(main(), null, 2));
