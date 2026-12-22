import type { Issue, IssueMap, Task } from "./task-contract.ts";

/** An issue as GitHub reports it now. */
type Live = typeof Issue.Type;

/** The saved link between each contract and its issue number. */
type Mapping = typeof IssueMap.Type;

/** Limit the queue without changing the graph used to verify prerequisites. */
export type QueueFilter = (task: typeof Task.Type, issue: Live) => boolean;

/** Match one exact GitHub label. */
export function labeled(issue: Live, label: string) {
  /** Ignore similarly named labels in other namespaces. */
  function exactName(entry: Live["labels"]["nodes"][number]) {
    return entry.name === label;
  }

  return issue.labels.nodes.some(exactName);
}

/** Restrict selection and ordering to the same priority vocabulary. */
function isPriority(value: string) {
  return value === "priority:high" || value === "priority:medium" || value === "priority:low";
}

/** Reject conflicting priorities instead of relying on GitHub label order. */
function priority(issue: Live) {
  let selected: string | undefined;

  for (const { name } of issue.labels.nodes) {
    if (!isPriority(name)) {
      continue;
    }

    if (selected) {
      throw Error(`Multiple priorities on #${issue.number}`);
    }

    selected = name;
  }

  return selected;
}

/** Untagged work keeps its backlog position alongside medium priority work. */
export function priorityRank(issue: Live) {
  switch (priority(issue)) {
    case "priority:high":
      return 0;
    case "priority:low":
      return 2;
    default:
      return 1;
  }
}

/** Limit the default queue to planned contracts. */
export function planned(task: typeof Task.Type) {
  return task.scope === "planned";
}

/** Batch approval never promotes a proposal into the planned graph. */
function approved(task: typeof Task.Type, issue: Live) {
  return planned(task) || labeled(issue, "proposal:approved");
}

/** A direct request covers only the named issue, including a one-off proposal. */
function oneIssue(value: string, map: Mapping): QueueFilter {
  /** Compare canonical strings to reject rounded or padded issue numbers. */
  function matchesNumber(row: Mapping["issues"][number]) {
    return `#${row.number}` === value;
  }

  /** Require a mapped issue before querying GitHub. */
  function knownIssue() {
    return map.issues.find(matchesNumber)?.number;
  }

  const number = knownIssue();

  if (number === undefined) {
    throw Error(`Unknown issue: ${value}`);
  }

  /** Leave dependencies outside the selection. */
  function requestedIssue(_task: typeof Task.Type, issue: Live) {
    return issue.number === number;
  }

  return requestedIssue;
}

/** Require agreement between the versioned area and the current GitHub milestone. */
function oneMilestone(area: string, map: Mapping): QueueFilter {
  const number = map.milestones[area]?.number;

  if (number === undefined) {
    throw Error(`Unknown milestone: ${area}`);
  }

  /** Stop on a moved issue rather than silently changing the authorized batch. */
  function matchesMilestone(task: typeof Task.Type, issue: Live) {
    if (!planned(task)) {
      return false;
    }

    const mapped = task.area === area;
    const assigned = issue.milestone?.number === number;

    if (mapped !== assigned) {
      throw Error(`Milestone mismatch on #${issue.number}`);
    }

    return mapped;
  }

  return matchesMilestone;
}

/** Require an explicit label even when filtering for medium priority. */
function onePriority(value: string): QueueFilter {
  /** Priority alone cannot approve a proposal. */
  function matchesPriority(task: typeof Task.Type, issue: Live) {
    return planned(task) && priority(issue) === value;
  }

  return matchesPriority;
}

/** Parse a single optional selector. Invalid input must never widen the queue. */
export function queueFilter(args: readonly string[], map: Mapping): QueueFilter {
  if (args.length > 1) {
    throw Error("Expected at most one queue selector");
  }

  const [value] = args;

  if (value === undefined) {
    return planned;
  }

  if (value === "--all") {
    return approved;
  }

  if (/^#[1-9]\d*$/u.test(value)) {
    return oneIssue(value, map);
  }

  if (/^milestone:[A-Z]+$/u.test(value)) {
    return oneMilestone(value.slice("milestone:".length), map);
  }

  if (isPriority(value)) {
    return onePriority(value);
  }

  throw Error("Expected #<number>, milestone:<area>, priority:high|medium|low or --all");
}
