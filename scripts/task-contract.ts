import { Schema as S } from "effect";
import { parallelSelection, type ParallelRun } from "./parallel-selection.ts";
import { labeled, planned, priorityRank, type QueueFilter } from "./task-selection.ts";

/** Supply text containing at least one character. */
const text = S.NonEmptyString;

/** Use uppercase letters, a hyphen, at least two digits and optional dotted numbers. */
const id = text.check(S.isPattern(/^[A-Z]+-\d{2,}(?:\.\d+)*$/u));

/** Append a colon, AC, a hyphen and at least two digits to task IDs. */
const criterion = text.check(S.isPattern(/^[A-Z]+-\d{2,}(?:\.\d+)*:AC-\d{2,}$/u));

/** Classify each task as planned work or a proposal. */
const scope = S.Literals([
  /** Identify planned work, which cannot depend directly on proposals. */
  "planned",
  /** Identify proposed work, which cannot directly block planned tasks. */
  "proposal",
]);

/** Supply a revision identifier containing exactly 40 lowercase hexadecimal digits. */
const revision = text.check(S.isPattern(/^[a-f0-9]{40}$/u));

/** Indicate whether verification passed, failed, never ran or proved inconclusive. */
const result = S.Literals([
  /** The check confirmed that the work met the criterion. */
  "pass",
  /** The acceptance check failed for this criterion. */
  "fail",
  /** Verification did not run for this criterion. */
  "not_run",
  /** The check could not determine whether the work met the criterion. */
  "inconclusive",
]);

/** Use positive report versions with one leading zero only for single digits. */
const reportVersion = text.check(S.isPattern(/^(?:0[1-9]|[1-9]\d+)$/u));

/** Locate a report in docs/reports.json by task ID and immutable acceptance version. */
const reportPointer = text.check(
  S.isPattern(/^docs\/reports\.json#\/[A-Z]+-\d{2,}(?:\.\d+)*\/(?:0[1-9]|[1-9]\d+)$/u),
);

/** Reports are addressed by task ID, then by immutable acceptance version. */
export const Reports = S.Record(
  id,
  S.Record(
    reportVersion,
    S.Struct({
      /** Give the report a nonempty title. */
      title: text,

      /** Identify the report's revision with exactly 40 lowercase hexadecimal digits. */
      revision,

      /** Describe the report's context in nonempty text. */
      context: text,

      /** Pair each reported criterion ID with an outcome and nonempty observations. */
      criteria: S.Record(
        criterion,
        S.Struct({
          /** Record whether the criterion check passed, failed, never ran or proved inconclusive. */
          result,
          /** Provide nonempty observations for this reported criterion. */
          observations: text,
        }),
      ),
    }),
  ),
);

/** Supply the task ID, title, area, scope, dependencies and acceptance criterion IDs. */
const mapping = {
  /** Identify the task across the backlog and issue map. */
  id,

  /** Give the mapped task a nonempty title. */
  title: text,

  /** Supply a nonempty task area to identify its milestone. */
  area: text,

  /** Distinguish planned tasks from proposals in the mapping. */
  scope,

  /** List dependency task IDs, using an empty list for none. */
  depends_on: S.Array(id),

  /** Provide at least one acceptance criterion ID for the task. */
  acceptance_ids: S.NonEmptyArray(criterion),
};

/** Canonical task contract. Lifecycle state belongs to GitHub. */
export const Task = S.Struct({
  /** Include the task details shared with its issue mapping. */
  ...mapping,

  /** Supply a nonempty description of the task's role. */
  role: text,

  /** Describe the problem the task addresses. */
  problem: text,

  /** State what the task aims to achieve. */
  goal: text,

  /** Explain the reasoning behind the task. */
  rationale: text,

  /** List at least one nonempty task output. */
  outputs: S.NonEmptyArray(text),

  /** Provide at least one nonempty acceptance criterion. */
  acceptance: S.NonEmptyArray(text),

  /** List any external inputs the task uses. */
  external_inputs: S.Array(text),

  /** Provide at least one fact with its kind, statement and source reference. */
  facts: S.NonEmptyArray(
    S.Struct({
      /** Classify the fact with a nonempty category. */
      kind: text,
      /** State the fact in nonempty text. */
      statement: text,
      /** Supply a nonempty reference to the fact's source. */
      source_ref: text,
    }),
  ),

  /** List any assumptions the task relies on. */
  assumptions: S.Array(text),

  /** List open questions, what each blocks and how to resolve each. */
  unknowns: S.Array(
    S.Struct({
      /** State the unresolved question in nonempty text. */
      question: text,
      /** Specify what the unresolved question blocks. */
      blocks: text,
      /** Describe how to resolve the outstanding question. */
      resolution: text,
    }),
  ),

  /** List at least one nonempty task constraint. */
  constraints: S.NonEmptyArray(text),

  /** List any goals the task explicitly excludes. */
  non_goals: S.Array(text),

  /** Provide at least one nonempty reference for task context. */
  context_refs: S.NonEmptyArray(text),

  /** Specify what reviewers should focus on. */
  review_focus: text,

  /** List any references for verifying the task. */
  verification_refs: S.Array(text),

  /** Optionally link to a specific acceptance version of the task's completion report. */
  completion_report: S.optionalKey(reportPointer),

  /** Optionally identify the verified revision with 40 lowercase hexadecimal digits. */
  verified_revision: S.optionalKey(revision),

  /** List evidence entries linking each check to a criterion, revision, outcome and artifact. */
  evidence: S.Array(
    S.Struct({
      /** Identify the acceptance criterion this evidence addresses. */
      acceptance_id: criterion,

      /** Identify the revision this evidence covers using 40 lowercase hexadecimal digits. */
      revision,

      /** Record whether verification passed, failed, never ran or proved inconclusive. */
      result: S.Literals([
        /** The evidence records a passing check for this criterion. */
        "pass",
        /** The evidence records a failed check for this criterion. */
        "fail",
        /** The evidence indicates that the check did not run. */
        "not_run",
        /** The check produced no definitive outcome for this criterion. */
        "inconclusive",
      ]),

      /** Describe the verification check in nonempty text. */
      check: text,

      /** Identify the supporting artifact with nonempty text. */
      artifact: text,
    }),
  ),
});

/** Supply a version 3 Tessera backlog with source, completion rule and nonempty task list. */
export const Backlog = S.Struct({
  /** Use version 3 of the backlog format. */
  format_version: S.Literal(3),

  /** Identify Tessera as the backlog's project. */
  project: S.Literal("Tessera"),

  /** Identify the backlog's source with nonempty text. */
  source: text,

  /** State the rule that determines task completion. */
  completion_rule: text,

  /** Include at least one task contract in the backlog. */
  tasks: S.NonEmptyArray(Task),
});

/** Map Tessera tasks to GitHub issues with source details, hashes, authority and milestones. */
export const IssueMap = S.Struct({
  /** Use the exact HTTPS repository URL for oberemokis/tessera on GitHub. */
  repository: S.Literal("https://github.com/oberemokis/tessera"),

  /** Identify the source revision with 40 lowercase hexadecimal digits. */
  source_revision: revision,

  /** Supply the source backlog's SHA-256 digest as nonempty text. */
  source_backlog_sha256: text,

  /** Supply the contract's SHA-256 digest as nonempty text. */
  contract_sha256: text,

  /** Name the issue mapping authority in nonempty text. */
  authority: text,

  /** Associate each listed area with a milestone number, title and URL. */
  milestones: S.Record(
    S.String,
    S.Struct({
      /** Identify the milestone by its GitHub number. */
      number: S.Number,
      /** Give the milestone a nonempty title. */
      title: text,
      /** Supply the milestone URL as nonempty text. */
      url: text,
    }),
  ),

  /** List task mappings with issue numbers, URLs, parent IDs and source dependencies. */
  issues: S.Array(
    S.Struct({
      /** Include the task's ID, title, area, scope, dependencies and acceptance criterion IDs. */
      ...mapping,

      /** Provide the GitHub issue number for this task. */
      number: S.Number,

      /** Supply the mapped issue's URL as nonempty text. */
      url: text,

      /** Supply the parent task ID or null for a top-level task. */
      parent_id: S.NullOr(id),

      /** List task dependency IDs in their original backlog order. */
      source_depends_on: S.Array(id),
    }),
  ),
});

/** Supply related issue numbers and indicate whether another page follows. */
const page = S.Struct({
  /** List the numbered issues on this page. */
  nodes: S.Array(
    S.Struct({
      /** Identify a related issue by its number. */
      number: S.Number,
    }),
  ),

  /** Provide pagination details for the related issues. */
  pageInfo: S.Struct({
    /** Indicate whether another page of related issues exists. */
    hasNextPage: S.Boolean,
  }),
});

/** Supply a live GitHub issue's number, state, body, labels, blockers and subissues. */
export const Issue = S.Struct({
  /** Identify the live issue by its GitHub number. */
  number: S.Number,

  /** Specify whether GitHub lists the issue as open or closed. */
  state: S.Literals([
    /** GitHub lists this issue as open. */
    "OPEN",
    /** GitHub reports closure, which alone cannot release dependent tasks. */
    "CLOSED",
  ]),

  /** Supply the issue body as potentially empty text. */
  body: S.String,

  /** Compare selected areas to the current assignment, including removed milestones. */
  milestone: S.NullOr(
    S.Struct({
      /** Use the repository milestone number independently of its display title. */
      number: S.Number,
    }),
  ),

  /** Supply the issue's label names and indicate whether more pages follow. */
  labels: S.Struct({
    /** List the issue labels on the current page. */
    nodes: S.Array(
      S.Struct({
        /** Give each issue label a nonempty name. */
        name: text,
      }),
    ),

    /** Provide pagination details for the issue's labels. */
    pageInfo: S.Struct({
      /** Indicate whether another page of labels follows. */
      hasNextPage: S.Boolean,
    }),
  }),

  /** List issues blocking this issue and indicate whether more pages follow. */
  blockedBy: page,

  /** List this issue's subissues and indicate whether more pages follow. */
  subIssues: page,
});

/** Supply task requirements and evidence independently of GitHub's issue lifecycle state. */
type Contract = typeof Task.Type;

/** Supply a live GitHub issue with its state, body, labels, blockers and subissues. */
type Live = typeof Issue.Type;

/** Evidence updates do not amend the published criteria. */
export function contractText(source: typeof Backlog.Type) {
  /** Omit verified revisions, completion report pointers and evidence while preserving other values. */
  function omitVerificationUpdates(key: string, value: unknown) {
    return ["verified_revision", "completion_report", "evidence"].includes(key) ? undefined : value;
  }

  return JSON.stringify(source, omitVerificationUpdates);
}

/** Reject direct dependencies on proposals from tasks outside the proposal set. */
function checkScope(tasks: readonly Contract[], graph: ReadonlyMap<string, readonly string[]>) {
  /** Return true when the task has proposal scope. */
  function isProposalTask(t: NonNullable<typeof tasks>[number]) {
    return t.scope === "proposal";
  }

  /** Return the task ID for this proposal. */
  function proposalTaskId(t: Contract) {
    return t.id;
  }

  /** Identify the tasks that cannot serve as planned prerequisites. */
  function proposalIds() {
    return tasks.filter(isProposalTask).map(proposalTaskId);
  }

  const proposals = new Set(proposalIds());

  for (const [key, deps] of graph) {
    /** Return true when the dependency ID belongs to a proposal. */
    function isProposalDependency(dep: string) {
      return proposals.has(dep);
    }

    /** A task outside the proposal set depends directly on a proposal. */
    function proposalBlocksNonProposal() {
      return !proposals.has(key) && deps.some(isProposalDependency);
    }

    if (proposalBlocksNonProposal()) {
      throw Error(`Proposal blocks ${key}`);
    }
  }
}

/** A closed issue alone must never release a dependent task. */
export function hasEvidence(task: Contract) {
  /** Return whether this criterion has passing evidence at the task's verified revision. */
  function hasPassingCriterionEvidence(id: string) {
    /** Match a passing entry to the requested criterion and the task's verified revision. */
    function matchesVerifiedCriterionPass(e: NonNullable<typeof task.evidence>[number]) {
      return e.acceptance_id === id && e.revision === task.verified_revision && e.result === "pass";
    }

    return task.evidence.some(matchesVerifiedCriterionPass);
  }

  /** Match the full set of criteria against a single published revision. */
  function coversEveryCriterion() {
    return (
      task.acceptance_ids.length === task.evidence.length &&
      task.acceptance_ids.every(hasPassingCriterionEvidence)
    );
  }

  return !!task.completion_report && !!task.verified_revision && coversEveryCriterion();
}

/** A shared file is insufficient: resolve the exact evidence for this task. */
export function resolveReport(task: Contract, reports: typeof Reports.Type) {
  const pointer = task.completion_report;

  const version = pointer?.split("/").at(-1);

  const report = version ? reports[task.id]?.[version] : undefined;

  /** Return whether any evidence matches this criterion's report pointer, revision and outcome. */
  function hasMatchingReportEvidence(key: string) {
    /** Match the evidence's criterion ID, artifact pointer, revision and outcome against the report. */
    function matchesReportEntry(e: NonNullable<typeof task.evidence>[number]) {
      return (
        e.acceptance_id === key &&
        e.artifact === pointer &&
        e.revision === report?.revision &&
        e.result === report?.criteria[key]?.result
      );
    }

    return task.evidence.some(matchesReportEntry);
  }

  /** Require report evidence for each acceptance criterion. */
  function hasCompleteEvidence() {
    return task.acceptance_ids.every(hasMatchingReportEvidence);
  }

  if (!report) {
    throw Error(`Missing or inconsistent report: ${task.id}`);
  }

  /** Require the exact report location, revision, criterion IDs and evidence count. */
  function hasCompleteReport(candidate: NonNullable<typeof report>) {
    return (
      pointer === `docs/reports.json#/${task.id}/${version}` &&
      candidate.revision === task.verified_revision &&
      Object.keys(candidate.criteria).length === task.acceptance_ids.length &&
      task.evidence.length === task.acceptance_ids.length &&
      hasCompleteEvidence()
    );
  }

  if (!hasCompleteReport(report)) {
    throw Error(`Missing or inconsistent report: ${task.id}`);
  }

  return report;
}

/** Include child completion edges when checking an execution graph. */
export function validateGraph(graph: ReadonlyMap<string, readonly string[]>) {
  const visiting = new Set<string>();

  const done = new Set<string>();

  /** Traverse each task's dependencies once, rejecting cycles and unknown task IDs. */
  function visit(key: string) {
    if (done.has(key)) {
      return;
    }

    if (visiting.has(key)) {
      throw Error(`Dependency cycle at ${key}`);
    }

    const edges = graph.get(key);
    if (!edges) {
      throw Error(`Unknown dependency ${key}`);
    }

    visiting.add(key);

    for (const edge of edges) {
      visit(edge);
    }

    visiting.delete(key);

    done.add(key);
  }

  for (const key of graph.keys()) {
    visit(key);
  }
}

/** Require the task's report output and reject supplied pointers outside that path. */
function validateReportPath(task: Contract) {
  const output = `docs/reports.json#/${task.id}`;

  /** Outputs omit the task's report location or a supplied pointer falls outside it. */
  function hasInvalidTaskReportPath() {
    return (
      !task.outputs.includes(output) ||
      (task.completion_report && !task.completion_report.startsWith(output + "/"))
    );
  }

  if (hasInvalidTaskReportPath()) {
    throw Error(`Invalid completion report: ${task.id}`);
  }
}

/** Return the task's issue mapping or reject missing, duplicate or inconsistent assignments. */
function mappedIssue(
  task: Contract,
  map: typeof IssueMap.Type,
  graph: ReadonlyMap<string, readonly string[]>,
  numbers: ReadonlySet<number>,
) {
  /** Return whether the mapped task ID matches the current task ID. */
  function matchesTaskId(i: NonNullable<typeof map.issues>[number]) {
    return i.id === task.id;
  }

  /** Find the first issue mapping for the current task ID. */
  function findMappedIssue() {
    return map.issues.find(matchesTaskId);
  }

  const row = findMappedIssue();

  const ids = task.acceptance_ids;

  if (graph.has(task.id)) {
    throw Error(`Invalid issue mapping: ${task.id}`);
  }

  if (!row) {
    throw Error(`Invalid issue mapping: ${task.id}`);
  }

  /** Check the issue number, milestone, contract fields and recorded dependencies. */
  function matchesIssueMapping(candidate: NonNullable<typeof row>) {
    return !(
      numbers.has(candidate.number) ||
      candidate.title !== task.title ||
      candidate.scope !== task.scope ||
      candidate.area !== task.area ||
      !map.milestones[candidate.area] ||
      candidate.url !== `${map.repository}/issues/${candidate.number}` ||
      JSON.stringify(ids) !== JSON.stringify(candidate.acceptance_ids) ||
      JSON.stringify(task.depends_on) !== JSON.stringify(candidate.source_depends_on)
    );
  }

  if (!matchesIssueMapping(row)) {
    throw Error(`Invalid issue mapping: ${task.id}`);
  }

  return row;
}

/** Reject duplicate or foreign criterion IDs, count mismatches and evidence for undeclared criteria. */
function validateCriteria(task: Contract) {
  const ids = task.acceptance_ids;

  /** Detect criterion IDs missing the task ID followed by a colon. */
  function lacksTaskCriterionPrefix(key: string) {
    return !key.startsWith(task.id + ":");
  }

  /** Detect evidence referencing a criterion outside this task's acceptance list. */
  function citesUndeclaredCriterion(e: NonNullable<typeof task.evidence>[number]) {
    return !ids.includes(e.acceptance_id);
  }

  /** Criterion counts differ, IDs repeat or lack task prefixes, or evidence cites unknown criteria. */
  function hasInvalidAcceptanceCriteria() {
    return (
      new Set(ids).size !== ids.length ||
      ids.length !== task.acceptance.length ||
      ids.some(lacksTaskCriterionPrefix) ||
      task.evidence.some(citesUndeclaredCriterion)
    );
  }

  if (hasInvalidAcceptanceCriteria()) {
    throw Error(`Invalid criteria: ${task.id}`);
  }
}

/** Make parents depend on children; reject unequal task and issue counts or unknown parents. */
function linkChildren(graph: Map<string, string[]>, map: typeof IssueMap.Type) {
  if (graph.size !== map.issues.length) {
    throw Error("Unexpected issue mapping");
  }

  for (const row of map.issues) {
    if (row.parent_id === null) {
      continue;
    }

    const parent = graph.get(row.parent_id);
    if (!parent) {
      throw Error(`Unknown parent ${row.parent_id}`);
    }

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

/** Resolve blocker and subissue task IDs; reject mismatched markers, incomplete collections or unmapped dependencies. */
function liveDependencies(issue: Live, key: string, names: ReadonlyMap<number, string>) {
  const pages = [issue.labels, issue.blockedBy, issue.subIssues];

  /** Return true when this issue collection has another page. */
  function hasMoreIssuePages(page: NonNullable<typeof pages>[number]) {
    return page.pageInfo.hasNextPage;
  }

  /** The body lacks the expected task prefix or any collection has another page. */
  function hasMismatchedOrIncompleteIssue() {
    return !issue.body.startsWith(`<!-- tessera-plan:${key} -->`) || pages.some(hasMoreIssuePages);
  }

  if (hasMismatchedOrIncompleteIssue()) {
    throw Error(`Incomplete or mismatched issue: ${key}`);
  }

  const dependencies = [...issue.blockedBy.nodes, ...issue.subIssues.nodes];

  /** Return a blocker or subissue's task ID, rejecting unmapped issue numbers. */
  function resolveDependencyTaskId({ number }: NonNullable<typeof dependencies>[number]) {
    const dependency = names.get(number);
    if (!dependency) {
      throw Error(`Unmapped blocker #${number}`);
    }

    return dependency;
  }

  return dependencies.map(resolveDependencyTaskId);
}

/** Resolve blocker numbers against the full mapping, including tasks outside this live page. */
function mappedTaskNames(map: typeof IssueMap.Type) {
  /** Pair each GitHub issue number with its mapped task ID. */
  function pairIssueWithTask(i: NonNullable<typeof map.issues>[number]) {
    return [i.number, i.id] as const;
  }

  /** Pair backlog task IDs with the corresponding GitHub issues. */
  function issuePairs() {
    return map.issues.map(pairIssueWithTask);
  }

  return new Map(issuePairs());
}

/** Return mapped GitHub issues and their dependency graph, rejecting incomplete or inconsistent task data. */
function liveGraph(tasks: readonly Contract[], map: typeof IssueMap.Type, live: readonly Live[]) {
  const names = mappedTaskNames(map);

  const issues = new Map<string, Live>();

  const graph = new Map<string, string[]>();

  for (const issue of live) {
    const key = names.get(issue.number);
    if (!key) {
      continue;
    }

    const dependencies = liveDependencies(issue, key, names);

    issues.set(key, issue);

    graph.set(key, dependencies);
  }

  if (issues.size !== tasks.length) {
    throw Error("Missing GitHub issues");
  }

  checkScope(tasks, graph);

  validateGraph(graph);

  return {
    issues,
    graph,
  };
}

/** Return a function that remembers completed tasks and verifies prerequisites recursively. */
function completionCheck(
  tasks: readonly Contract[],
  issues: ReadonlyMap<string, Live>,
  graph: ReadonlyMap<string, readonly string[]>,
) {
  const accepted = new Set<string>();

  // A reopened prerequisite invalidates downstream eligibility transitively.

  /** Require a known task, closed issue, evidence, and recursively completed prerequisites. */
  function complete(id: string): boolean {
    if (accepted.has(id)) {
      return true;
    }

    /** Test whether this task's ID matches the requested ID. */
    function matchesTaskId(t: NonNullable<typeof tasks>[number]) {
      return t.id === id;
    }

    /** Find the first task with the requested ID, if any. */
    function findTaskById() {
      return tasks.find(matchesTaskId);
    }

    const task = findTaskById();

    /** The task lacks a definition, closed issue, evidence, or fully satisfied prerequisite list. */
    function failsCompletionRequirements() {
      return (
        !task ||
        issues.get(id)?.state !== "CLOSED" ||
        !hasEvidence(task) ||
        !graph.get(id)?.every(complete)
      );
    }

    if (failsCompletionRequirements()) {
      return false;
    }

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

  /** The owner allowed this task to run beside another one. */
  function mayRunBeside(task: Contract) {
    return labeled(issueFor(task), "parallel:approved");
  }

  /** Two tasks may be open at once only if the owner approved both. A third never fits. */
  function isApprovedPair(tasks: readonly Contract[]) {
    return tasks.length === 2 && tasks.every(mayRunBeside);
  }

  /** Stop on conflicting ownership before choosing or declaring the selected queue done. */
  function choose(tasks: readonly Contract[], parallel?: ParallelRun) {
    /** Look outside the filter to prevent concurrent claims. */
    function activeClaims() {
      return tasks.filter(active);
    }

    const claims = activeClaims();

    /** One writer is always allowed, and two only as an approved pair. */
    function hasCompetingClaims() {
      return claims.length > 1 && !isApprovedPair(claims);
    }

    /** Retain the full graph for completion checks even for a single issue. */
    function unfinishedTasks() {
      return tasks.filter(unfinished);
    }

    const remaining = unfinishedTasks();

    /** Resolve dependencies against the full graph before ranking parallel candidates. */
    function readyTasks() {
      return remaining.filter(eligible);
    }

    if (parallel) {
      return parallelSelection(parallel, claims, readyTasks(), remaining.length, issueFor);
    }

    if (hasCompetingClaims()) {
      throw Error("Multiple active tasks");
    }

    /** The selected queue contains this claim. */
    function isRequested(claim: Contract) {
      return remaining.includes(claim);
    }

    /** A request resumes its own claim and leaves the other one of a pair alone. */
    function requestedClaims() {
      return claims.filter(isRequested);
    }

    const requested = requestedClaims();

    const ready = highestPriority(requested.length ? requested : remaining);

    const [claim] = claims;

    /** A different queue cannot displace an existing writer, unless it starts the approved second task. */
    function isOutsideQueue(candidate: Contract | undefined): candidate is Contract {
      const startsPair = ready !== undefined && isApprovedPair([...claims, ready]);

      return candidate !== undefined && requested.length === 0 && !startsPair;
    }

    if (isOutsideQueue(claim)) {
      return outsideQueue(remaining.length, issueFor(claim).number);
    }

    if (!ready) {
      return remaining.length ? blockedTasks(remaining.length) : noRemainingTasks();
    }

    const details = claimDetails(ready, issueFor(ready), remaining.length);

    return requested.length ? resumedTask(details) : availableTask(details);
  }

  return choose;
}

/** Preview one task or an explicit parallel batch without changing GitHub. */
export function nextTask(
  tasks: readonly Contract[],
  map: typeof IssueMap.Type,
  live: readonly Live[],
  matches: QueueFilter = planned,
  parallel?: ParallelRun,
) {
  validate(tasks, map);

  const { issues, graph } = liveGraph(tasks, map, live);

  const complete = completionCheck(tasks, issues, graph);

  const choose = taskSelection(issues, graph, complete, matches);

  return choose(tasks, parallel);
}
