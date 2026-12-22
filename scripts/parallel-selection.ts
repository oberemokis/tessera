import type { Issue, IssueMap, Task } from "./task-contract.ts";
import { priorityRank, queueFilter } from "./task-selection.ts";

/** One decoded backlog entry. */
type Contract = typeof Task.Type;

/** A single controller's capacity and previously verified active claims. */
export type ParallelRun = {
  /** Maximum concurrent leads, including resumed work. */
  readonly limit: number;
  /** Exact issue numbers from the controller's reconciled checkpoint. */
  readonly owned: readonly number[];
};

/** Keep auto conservative and leave room for the controller. */
function capacity(value: string | undefined, processors: number) {
  if (value === "auto") {
    return Math.max(1, Math.min(3, processors - 1));
  }

  if (!/^[1-4]$/u.test(value ?? "")) {
    throw Error("Expected --parallel 1..4 or auto");
  }

  return Number(value);
}

/** Keep the exact decimal format for both issue lists and single IDs. */
function issueNumbers(list: string) {
  return list.split(",").map(Number);
}

/** Reject unknown options, zero, leading zeroes and empty elements. */
function ownedList(args: readonly string[], list: string | undefined): list is string {
  return (
    args.length === 2 &&
    args[0] === "--owned" &&
    list !== undefined &&
    /^[1-9]\d*(?:,[1-9]\d*)*$/u.test(list)
  );
}

/** Verify that every ID fits in the checkpoint without rounding or repetition. */
function validClaims(numbers: readonly number[], limit: number) {
  return (
    numbers.length <= limit &&
    new Set(numbers).size === numbers.length &&
    numbers.every(Number.isSafeInteger)
  );
}

/** Reject empty, repeated and rounded issue numbers before any network call. */
function ownedIssues(args: readonly string[], limit: number) {
  if (!args.length) {
    return [];
  }

  const list = args[1];

  if (!ownedList(args, list)) {
    throw Error("Expected --owned followed by comma-separated issue numbers");
  }

  const numbers = issueNumbers(list);

  if (!validClaims(numbers, limit)) {
    throw Error("Invalid owned claims");
  }

  return numbers;
}

/** Only the initial preview may resolve auto from current processor availability. */
function unresolvedResume(value: string | undefined, extra: number) {
  return value === "auto" && extra > 0;
}

/** Without an explicit batch, preserve the serial selector and its result shape. */
function serialRequest(args: readonly string[], map: typeof IssueMap.Type) {
  return {
    matches: queueFilter(args, map),
    parallel: undefined,
  };
}

/** Resolve capacity once and validate resumed claims against that exact limit. */
function parallelRequest(
  args: readonly string[],
  map: typeof IssueMap.Type,
  offset: number,
  processors: number,
) {
  const value = args[offset + 1];

  if (unresolvedResume(value, args.length - offset - 2)) {
    throw Error("Expected the saved numeric --parallel limit on recovery");
  }

  const limit = capacity(value, processors);

  return {
    matches: queueFilter(args.slice(0, offset), map),
    parallel: {
      limit,
      owned: ownedIssues(args.slice(offset + 2), limit),
    },
  };
}

/** Preserve the serial grammar unless the controller explicitly requests a batch. */
export function queueRequest(
  args: readonly string[],
  map: typeof IssueMap.Type,
  processors: number,
) {
  const offset = args.indexOf("--parallel");

  if (offset === -1) {
    return serialRequest(args, map);
  }

  if (args[0]?.startsWith("#")) {
    throw Error("A direct issue cannot start a parallel queue");
  }

  return parallelRequest(args, map, offset, processors);
}

/** A pattern or noncanonical segment cannot establish an exclusive file boundary. */
function uncertain(path: string) {
  return !/^[a-z0-9._/-]+$/u.test(path) || path.split("/").some(ambiguous);
}

/** Unknown outputs reserve the entire checkout. Fold case for insensitive filesystems. */
function reservation(output: string) {
  const path = output.replace(/\/$/u, "").toLowerCase();

  if (uncertain(path)) {
    return "";
  }

  return path;
}

/** Exclude path aliases and empty segments. */
function ambiguous(segment: string) {
  return !segment || segment === "." || segment === "..";
}

/** Only the controller writes the per-task report after serial integration. */
function reservations(task: Contract) {
  /** Keep every other declared output, including shared metadata. */
  function belongsToLead(output: string) {
    return output !== `docs/reports.json#/${task.id}`;
  }

  /** Normalize all paths except the controller's single report entry. */
  function declaredPaths() {
    return task.outputs.filter(belongsToLead).map(reservation);
  }

  const paths = declaredPaths();

  return paths.length ? paths : [""];
}

/** Require a capacity that can hold every saved claim. */
function validCapacity(run: ParallelRun) {
  return (
    Number.isInteger(run.limit) && run.limit >= 1 && run.limit <= 4 && run.owned.length <= run.limit
  );
}

/** Compare whole segments so api/ covers api/x.ts but leaves api-client/ free. */
function conflict(path: string, other: string) {
  return (
    !path ||
    !other ||
    path === other ||
    path.startsWith(`${other}/`) ||
    other.startsWith(`${path}/`)
  );
}

/** An unbounded reservation excludes all other writers. */
function overlaps(paths: readonly string[], reserved: readonly string[]) {
  for (const path of paths) {
    for (const other of reserved) {
      if (conflict(path, other)) {
        return true;
      }
    }
  }

  return false;
}

/** Use the first output's module and stable issue number across refills. */
function leadName(paths: readonly string[], number: number) {
  const [root] = paths[0]?.split("/") ?? [];
  const module = root?.replace(/\..*$/u, "").replace(/_/gu, "-") || "project";

  return `lead-${module}-${number}`;
}

/** Schedule only eligible tasks after verifying ownership across the full graph. */
export function parallelSelection(
  run: ParallelRun,
  claims: readonly Contract[],
  ready: readonly Contract[],
  remaining: number,
  issueFor: (task: Contract) => typeof Issue.Type,
) {
  const owned = new Set(run.owned);

  /** A missing, foreign, filtered or newly blocked claim invalidates the plan. */
  function reconciled(task: Contract) {
    return owned.has(issueFor(task).number) && ready.includes(task);
  }

  /** A matching count cannot excuse a foreign or newly blocked claim. */
  function consistentClaims() {
    return claims.length === run.owned.length && claims.every(reconciled);
  }

  if (!validCapacity(run)) {
    throw Error("Invalid parallel capacity");
  }

  if (!consistentClaims()) {
    /** Surface only public numbers so a controller can reconcile the correct issues. */
    function issueNumber(task: Contract) {
      return issueFor(task).number;
    }

    /** Expose only issue numbers in the reconciliation diagnostic. */
    function liveNumbers() {
      return claims.map(issueNumber).join(",") || "none";
    }

    const active = liveNumbers();
    const expected = run.owned.join(",") || "none";

    throw Error(`Reconcile all active claims: live=${active}, owned=${expected}`);
  }

  /** Keep existing assignments ahead of new work, then use stable priority order. */
  function candidate(task: Contract) {
    const issue = issueFor(task);
    const resume = owned.has(issue.number);
    const rank = priorityRank(issue);

    return {
      task,
      number: issue.number,
      rank: resume ? -1 : rank,
      resume,
    };
  }

  /** Stable sorting leaves ties in backlog order. */
  function compare(a: ReturnType<typeof candidate>, b: ReturnType<typeof candidate>) {
    return a.rank - b.rank;
  }

  /** Keep existing claims ahead of new work regardless of their priority. */
  function orderedCandidates() {
    return ready.map(candidate).sort(compare);
  }

  const reserved: string[] = [];
  const lanes = [];

  for (const { task, number, resume } of orderedCandidates()) {
    const paths = reservations(task);

    if (overlaps(paths, reserved)) {
      if (resume) {
        throw Error("Owned claims have overlapping outputs");
      }

      continue;
    }

    reserved.push(...paths);

    lanes.push({
      lead: leadName(paths, number),
      state: resume ? "resume" : "ready",
      id: task.id,
      number,
      title: task.title,
      outputs: task.outputs,
    });

    if (lanes.length === run.limit) {
      break;
    }
  }

  return {
    state: parallelState(claims.length, lanes.length, remaining),
    limit: run.limit,
    remaining,
    lanes,
  };
}

/** Existing writers must be reconciled before filling free slots. */
function parallelState(active: number, selected: number, remaining: number) {
  if (active) {
    return "resume";
  }

  if (selected) {
    return "ready";
  }

  return remaining ? "blocked" : "done";
}
