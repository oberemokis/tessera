import { Schema as S } from "effect";
import { labeled, planned, priorityRank, type QueueFilter } from "./task-selection.ts";

const text = S.NonEmptyString;
const id = text.check(S.isPattern(/^[A-Z]+-\d{2,}(?:\.\d+)*$/u));
const criterion = text.check(S.isPattern(/^[A-Z]+-\d{2,}(?:\.\d+)*:AC-\d{2,}$/u));
const scope = S.Literals(["planned", "proposal"]);
const revision = text.check(S.isPattern(/^[a-f0-9]{40}$/u));
const result = S.Literals(["pass", "fail", "not_run", "inconclusive"]);

const reportVersion = text.check(S.isPattern(/^(?:0[1-9]|[1-9]\d+)$/u));
const reportPointer = text.check(
  S.isPattern(/^docs\/reports\.json#\/[A-Z]+-\d{2,}(?:\.\d+)*\/(?:0[1-9]|[1-9]\d+)$/u),
);

/** Reports are addressed by task ID, then by immutable acceptance version. */
export const Reports = S.Record(
  id,
  S.Record(
    reportVersion,
    S.Struct({
      title: text,
      revision,
      context: text,
      criteria: S.Record(criterion, S.Struct({ result, observations: text })),
    }),
  ),
);

const mapping = {
  id,
  title: text,
  area: text,
  scope,
  depends_on: S.Array(id),
  acceptance_ids: S.NonEmptyArray(criterion),
};

/** Canonical task contract. Lifecycle state belongs to GitHub. */
export const Task = S.Struct({
  ...mapping,
  role: text,
  problem: text,
  goal: text,
  rationale: text,
  outputs: S.NonEmptyArray(text),
  acceptance: S.NonEmptyArray(text),
  external_inputs: S.Array(text),
  facts: S.NonEmptyArray(S.Struct({ kind: text, statement: text, source_ref: text })),
  assumptions: S.Array(text),
  unknowns: S.Array(S.Struct({ question: text, blocks: text, resolution: text })),
  constraints: S.NonEmptyArray(text),
  non_goals: S.Array(text),
  context_refs: S.NonEmptyArray(text),
  review_focus: text,
  verification_refs: S.Array(text),
  completion_report: S.optionalKey(reportPointer),
  verified_revision: S.optionalKey(revision),
  evidence: S.Array(
    S.Struct({
      acceptance_id: criterion,
      revision,
      result: S.Literals(["pass", "fail", "not_run", "inconclusive"]),
      check: text,
      artifact: text,
    }),
  ),
});

export const Backlog = S.Struct({
  format_version: S.Literal(3),
  project: S.Literal("Tessera"),
  source: text,
  completion_rule: text,
  tasks: S.NonEmptyArray(Task),
});

export const IssueMap = S.Struct({
  repository: S.Literal("https://github.com/oberemokis/tessera"),
  source_revision: revision,
  source_backlog_sha256: text,
  contract_sha256: text,
  authority: text,
  milestones: S.Record(S.String, S.Struct({ number: S.Number, title: text, url: text })),
  issues: S.Array(
    S.Struct({
      ...mapping,
      number: S.Number,
      url: text,
      parent_id: S.NullOr(id),
      source_depends_on: S.Array(id),
    }),
  ),
});

const page = S.Struct({
  nodes: S.Array(S.Struct({ number: S.Number })),
  pageInfo: S.Struct({ hasNextPage: S.Boolean }),
});

export const Issue = S.Struct({
  number: S.Number,
  state: S.Literals(["OPEN", "CLOSED"]),
  body: S.String,

  /** Compare selected areas to the current assignment, including removed milestones. */
  milestone: S.NullOr(
    S.Struct({
      /** Use the repository milestone number independently of its display title. */
      number: S.Number,
    }),
  ),

  labels: S.Struct({
    nodes: S.Array(S.Struct({ name: text })),
    pageInfo: S.Struct({ hasNextPage: S.Boolean }),
  }),
  blockedBy: page,
  subIssues: page,
});

type Contract = typeof Task.Type;
type Live = typeof Issue.Type;

/** Evidence updates do not amend the published criteria. */
export function contractText(source: typeof Backlog.Type) {
  return JSON.stringify(source, (key, value: unknown) =>
    ["verified_revision", "completion_report", "evidence"].includes(key) ? undefined : value,
  );
}

function checkScope(tasks: readonly Contract[], graph: ReadonlyMap<string, readonly string[]>) {
  const proposals = new Set(tasks.filter((t) => t.scope === "proposal").map((t) => t.id));

  for (const [key, deps] of graph) {
    if (!proposals.has(key) && deps.some((dep) => proposals.has(dep)))
      throw Error(`Proposal blocks ${key}`);
  }
}

/** A closed issue alone must never release a dependent task. */
export function hasEvidence(task: Contract) {
  return Boolean(
    task.completion_report &&
    task.verified_revision &&
    task.acceptance_ids.length === task.evidence.length &&
    task.acceptance_ids.every((id) =>
      task.evidence.some(
        (e) =>
          e.acceptance_id === id && e.revision === task.verified_revision && e.result === "pass",
      ),
    ),
  );
}

/** A shared file is insufficient: resolve the exact evidence for this task. */
export function resolveReport(task: Contract, reports: typeof Reports.Type) {
  const pointer = task.completion_report;
  const version = pointer?.split("/").at(-1);
  const report = version && reports[task.id]?.[version];

  if (
    !report ||
    pointer !== `docs/reports.json#/${task.id}/${version}` ||
    report.revision !== task.verified_revision ||
    Object.keys(report.criteria).length !== task.acceptance_ids.length ||
    task.evidence.length !== task.acceptance_ids.length ||
    !task.acceptance_ids.every((key) =>
      task.evidence.some(
        (e) =>
          e.acceptance_id === key &&
          e.artifact === pointer &&
          e.revision === report.revision &&
          e.result === report.criteria[key]?.result,
      ),
    )
  ) {
    throw Error(`Missing or inconsistent report: ${task.id}`);
  }

  return report;
}

/** Include child completion edges when checking an execution graph. */
export function validateGraph(graph: ReadonlyMap<string, readonly string[]>) {
  const visiting = new Set<string>();
  const done = new Set<string>();

  function visit(key: string) {
    if (done.has(key)) return;
    if (visiting.has(key)) throw Error(`Dependency cycle at ${key}`);

    const edges = graph.get(key);
    if (!edges) throw Error(`Unknown dependency ${key}`);

    visiting.add(key);
    for (const edge of edges) visit(edge);
    visiting.delete(key);
    done.add(key);
  }

  for (const key of graph.keys()) visit(key);
}

function validateReportPath(task: Contract) {
  const output = `docs/reports.json#/${task.id}`;

  if (
    !task.outputs.includes(output) ||
    (task.completion_report && !task.completion_report.startsWith(output + "/"))
  ) {
    throw Error(`Invalid completion report: ${task.id}`);
  }
}

function mappedIssue(
  task: Contract,
  map: typeof IssueMap.Type,
  graph: ReadonlyMap<string, readonly string[]>,
  numbers: ReadonlySet<number>,
) {
  const row = map.issues.find((i) => i.id === task.id);
  const ids = task.acceptance_ids;

  if (
    graph.has(task.id) ||
    !row ||
    numbers.has(row.number) ||
    row.title !== task.title ||
    row.scope !== task.scope ||
    row.area !== task.area ||
    !map.milestones[row.area] ||
    row.url !== `${map.repository}/issues/${row.number}` ||
    JSON.stringify(ids) !== JSON.stringify(row.acceptance_ids) ||
    JSON.stringify(task.depends_on) !== JSON.stringify(row.source_depends_on)
  ) {
    throw Error(`Invalid issue mapping: ${task.id}`);
  }

  return row;
}

function validateCriteria(task: Contract) {
  const ids = task.acceptance_ids;

  if (
    new Set(ids).size !== ids.length ||
    ids.length !== task.acceptance.length ||
    ids.some((key) => !key.startsWith(task.id + ":")) ||
    task.evidence.some((e) => !ids.includes(e.acceptance_id))
  ) {
    throw Error(`Invalid criteria: ${task.id}`);
  }
}

function linkChildren(graph: Map<string, string[]>, map: typeof IssueMap.Type) {
  if (graph.size !== map.issues.length) throw Error("Unexpected issue mapping");

  for (const row of map.issues) {
    if (row.parent_id === null) continue;

    const parent = graph.get(row.parent_id);
    if (!parent) throw Error(`Unknown parent ${row.parent_id}`);

    parent.push(row.id);
  }
}

/** Check stable identity before resolving the working graph from GitHub. */
export function validate(tasks: readonly Contract[], map: typeof IssueMap.Type) {
  const graph = new Map<string, string[]>();
  const numbers = new Set<number>();

  for (const task of tasks) {
    validateReportPath(task);

    const row = mappedIssue(task, map, graph, numbers);
    validateCriteria(task);

    numbers.add(row.number);
    graph.set(task.id, [...task.depends_on]);
  }

  linkChildren(graph, map);
  checkScope(tasks, graph);
  validateGraph(graph);
}

function liveDependencies(issue: Live, key: string, names: ReadonlyMap<number, string>) {
  const pages = [issue.labels, issue.blockedBy, issue.subIssues];

  if (
    !issue.body.startsWith(`<!-- tessera-plan:${key} -->`) ||
    pages.some((page) => page.pageInfo.hasNextPage)
  ) {
    throw Error(`Incomplete or mismatched issue: ${key}`);
  }

  const dependencies = [...issue.blockedBy.nodes, ...issue.subIssues.nodes];

  return dependencies.map(({ number }) => {
    const dependency = names.get(number);
    if (!dependency) throw Error(`Unmapped blocker #${number}`);

    return dependency;
  });
}

function liveGraph(tasks: readonly Contract[], map: typeof IssueMap.Type, live: readonly Live[]) {
  const names = new Map(map.issues.map((i) => [i.number, i.id]));
  const issues = new Map<string, Live>();
  const graph = new Map<string, string[]>();

  for (const issue of live) {
    const key = names.get(issue.number);
    if (!key) continue;

    const dependencies = liveDependencies(issue, key, names);

    issues.set(key, issue);
    graph.set(key, dependencies);
  }

  if (issues.size !== tasks.length) throw Error("Missing GitHub issues");

  checkScope(tasks, graph);
  validateGraph(graph);

  return { issues, graph };
}

function completionCheck(
  tasks: readonly Contract[],
  issues: ReadonlyMap<string, Live>,
  graph: ReadonlyMap<string, readonly string[]>,
) {
  const accepted = new Set<string>();

  // A reopened prerequisite invalidates downstream eligibility transitively.
  function complete(id: string): boolean {
    if (accepted.has(id)) return true;

    const task = tasks.find((t) => t.id === id);

    if (
      !task ||
      issues.get(id)?.state !== "CLOSED" ||
      !hasEvidence(task) ||
      !graph.get(id)?.every(complete)
    )
      return false;

    accepted.add(id);
    return true;
  }

  return complete;
}

/** Queue state when no task can be claimed or resumed. */
type UnassignedQueue = {
  /** Distinguish an exhausted queue from one waiting on dependencies. */
  state: string;
  /** Count unfinished tasks within the selected scope. */
  remaining: number;
  /** An active issue outside the requested scope requires reconciliation. */
  activeIssue?: number;
  /** An unassigned queue exposes no task identifier. */
  id?: never;
  /** No issue was selected. */
  number?: never;
  /** No task title is available without a selection. */
  title?: never;
};

/** Finish only the requested queue. */
function noRemainingTasks(): UnassignedQueue {
  return {
    state: "done",
    remaining: 0,
  };
}

/** Retain the unfinished count when no claim has satisfied dependencies. */
function blockedTasks(remaining: number): UnassignedQueue {
  return {
    state: "blocked",
    remaining,
  };
}

/** Report which claim requires reconciliation without selecting it for execution. */
function outsideQueue(remaining: number, activeIssue: number): UnassignedQueue {
  return {
    state: "blocked",
    remaining,
    activeIssue,
  };
}

/** Return the public task details for an eligible issue. */
function claimDetails(
  task: Contract,
  issue:
    /** The issue supplies its public number. */
    | Live
    /** A local contract may have no corresponding issue. */
    | undefined,
  remaining: number,
) {
  return {
    id: task.id,
    number: issue?.number,
    title: task.title,
    remaining,
  };
}

/** Keep an eligible active claim ahead of any new work. */
function resumedTask(details: ReturnType<typeof claimDetails>) {
  return {
    state: "resume",
    ...details,
  };
}

/** Offer new work only when there is no active claim. */
function availableTask(details: ReturnType<typeof claimDetails>) {
  return {
    state: "ready",
    ...details,
  };
}

/** Bind selection to one validated GitHub snapshot and the operator's scope. */
function taskSelection(
  issues: ReadonlyMap<string, Live>,
  graph: ReadonlyMap<string, readonly string[]>,
  complete: (id: string) => boolean,
  matches: QueueFilter,
) {
  /** A missing issue cannot be interpreted as a completed or excluded task. */
  function issueFor(task: Contract) {
    const issue = issues.get(task.id);

    if (!issue) {
      throw Error(`Missing GitHub issue: ${task.id}`);
    }

    return issue;
  }

  /** Count only unfinished work in the requested queue. */
  function unfinished(task: Contract) {
    return !complete(task.id) && matches(task, issueFor(task));
  }

  /** Check ownership across every scope, including a proposal whose approval was revoked. */
  function active(task: Contract) {
    return labeled(issueFor(task), "status:active") && !complete(task.id);
  }

  /** A selector cannot bypass live scope, blockers or unpublished prerequisites. */
  function eligible(task: Contract) {
    const issue = issueFor(task);

    return (
      issue.state === "OPEN" &&
      labeled(issue, `scope:${task.scope}`) &&
      !labeled(issue, "status:blocked") &&
      graph.get(task.id)?.every(complete)
    );
  }

  /** Preserve backlog order within a priority and never displace an active claim. */
  function highestPriority(candidates: readonly Contract[]) {
    let best: Contract | undefined;
    let rank = Infinity;

    for (const task of candidates) {
      if (!eligible(task)) {
        continue;
      }

      const candidateRank = priorityRank(issueFor(task));

      if (candidateRank < rank) {
        best = task;
        rank = candidateRank;
      }
    }

    return best;
  }

  /** Stop on conflicting ownership before choosing or declaring the selected queue done. */
  function choose(tasks: readonly Contract[]) {
    /** Look outside the filter to prevent concurrent claims. */
    function activeClaims() {
      return tasks.filter(active);
    }

    const claims = activeClaims();

    if (claims.length > 1) {
      throw Error("Multiple active tasks");
    }

    /** Retain the full graph for completion checks even for a single issue. */
    function unfinishedTasks() {
      return tasks.filter(unfinished);
    }

    const remaining = unfinishedTasks();

    const [claim] = claims;

    /** A different queue cannot displace an existing writer, even with no matches. */
    function conflictingClaim() {
      return claim && !remaining.includes(claim) ? issueFor(claim).number : undefined;
    }

    const activeIssue = conflictingClaim();

    if (activeIssue !== undefined) {
      return outsideQueue(remaining.length, activeIssue);
    }

    const ready = highestPriority(claim ? claims : remaining);

    if (!ready) {
      return remaining.length ? blockedTasks(remaining.length) : noRemainingTasks();
    }

    const details = claimDetails(ready, issueFor(ready), remaining.length);

    return claim ? resumedTask(details) : availableTask(details);
  }

  return choose;
}

/** Select one eligible task or reject a conflicting active claim without changing GitHub. */
export function nextTask(
  tasks: readonly Contract[],
  map: typeof IssueMap.Type,
  live: readonly Live[],
  matches: QueueFilter = planned,
) {
  validate(tasks, map);

  const { issues, graph } = liveGraph(tasks, map, live);

  const complete = completionCheck(tasks, issues, graph);

  const choose = taskSelection(issues, graph, complete, matches);

  return choose(tasks);
}
