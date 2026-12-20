import { readFileSync } from "node:fs";
import { Schema, Result } from "effect";
import { expect, test } from "vitest";
import { queueFilter } from "./task-selection.ts";
import {
  Backlog,
  IssueMap,
  nextTask,
  validate,
  contractText,
  Reports,
  resolveReport,
} from "./task-contract.ts";

const read = (path: string): unknown => JSON.parse(readFileSync(`docs/tasks/${path}.json`, "utf8"));
const source = Schema.decodeUnknownSync(Backlog)(read("backlog"));
const mapping = Schema.decodeUnknownSync(IssueMap)(read("github-issues"));

const tasks = source.tasks.slice(0, 3).map((t) => ({ ...t, evidence: [] }));
const map = { ...mapping, issues: mapping.issues.slice(0, 3) };
const pageInfo = { hasNextPage: false };

function fixture() {
  return map.issues.map((i) => ({
    number: i.number,
    state: "OPEN" as const,
    body: `<!-- tessera-plan:${i.id} -->`,
    milestone: {
      number: 1,
    },
    labels: { nodes: [{ name: "scope:planned" }], pageInfo },
    blockedBy: { nodes: i.number === 1 ? [] : [{ number: i.number - 1 }], pageInfo },
    subIssues: { nodes: Array<{ number: number }>(), pageInfo },
  }));
}

function firstTaskFixture() {
  const [first, ...rest] = tasks;
  if (!first) throw Error("Missing first task");

  const live = fixture();
  const issue = live[0];
  if (!issue) throw Error("Missing first issue");

  const closed = [{ ...issue, state: "CLOSED" as const }, ...live.slice(1)];
  const revision = "a".repeat(40);

  const completed = {
    ...first,
    verified_revision: revision,
    completion_report: "docs/reports.json#/A-01/01",
    evidence: first.acceptance_ids.map((acceptance_id) => ({
      acceptance_id,
      revision,
      result: "pass" as const,
      check: "fixture",
      artifact: "docs/reports.json#/A-01/01",
    })),
  };

  return { first, rest, live, issue, closed, completed };
}

test("a stale pass or closed issue cannot authorize a dependent task", () => {
  const { rest, closed, completed } = firstTaskFixture();

  expect(nextTask(tasks, map, closed).state).toBe("blocked");
  expect(
    nextTask([{ ...completed, verified_revision: "b".repeat(40) }, ...rest], map, closed).state,
  ).toBe("blocked");
  expect(nextTask([completed, ...rest], map, closed)).toMatchObject({ id: "A-02" });
});

test("resume the active claim before selecting another task", () => {
  const { rest, live, issue, completed } = firstTaskFixture();

  issue.labels.nodes.push({ name: "status:active" });

  expect(nextTask([completed, ...rest], map, live)).toMatchObject({ state: "resume", id: "A-01" });
});

test("validate the report path and exclude evidence from the contract digest", () => {
  const { first, rest, completed } = firstTaskFixture();

  expect(() => validate([{ ...completed, completion_report: "core/" }, ...rest], map)).toThrow(
    /report/,
  );

  expect(contractText({ ...source, tasks: [first] })).toBe(
    contractText({ ...source, tasks: [completed] }),
  );
  expect(contractText({ ...source, tasks: [first] })).not.toBe(
    contractText({ ...source, tasks: [{ ...first, title: "Changed" }] }),
  );
});

test("a live proposal cannot be a release prerequisite", () => {
  const live = fixture();
  live[0]?.blockedBy.nodes.push({ number: 3 });
  const proposed = { scope: "proposal" as const };

  expect(() =>
    nextTask(
      tasks.map((t) => (t.id === "A-03" ? { ...t, ...proposed } : t)),
      { ...map, issues: map.issues.map((i) => (i.number === 3 ? { ...i, ...proposed } : i)) },
      live,
    ),
  ).toThrow(/Proposal/);
});
test("use live dependencies, skip a blocked task and resume a claim", () => {
  const live = fixture();
  live[0]?.labels.nodes.push({ name: "status:blocked" });
  live[2]?.blockedBy.nodes.pop();
  live[2]?.labels.nodes.push({ name: "status:active" });

  expect(nextTask(tasks, map, live)).toMatchObject({ state: "resume", id: "A-03" });
});

test("reject a parent completion cycle or mismatched task IDs", () => {
  const live = fixture();
  live[0]?.subIssues.nodes.push({ number: 2 });

  expect(() => nextTask(tasks, map, live)).toThrow(/cycle/);
  expect(() => validate(tasks, { ...map, issues: map.issues.slice(1) })).toThrow(/mapping/);
});

test("a report must match the selected version, revision and every criterion", () => {
  const reports = Schema.decodeUnknownSync(Reports)(read("../reports"));
  const first = source.tasks[0];
  const original = resolveReport(first, reports);

  const pointer = "docs/reports.json#/A-01/02";
  const retry = {
    ...first,
    completion_report: pointer,
    evidence: first.evidence.map((e) => ({ ...e, artifact: pointer })),
  };

  expect(() => resolveReport(retry, reports)).toThrow(/report/);

  const withRetry = (report: typeof original) => ({ "A-01": { "01": original, "02": report } });

  expect(() => resolveReport(retry, withRetry({ ...original, revision: "b".repeat(40) }))).toThrow(
    /report/,
  );
  expect(() => resolveReport(retry, withRetry({ ...original, criteria: {} }))).toThrow(/report/);
  expect(() => resolveReport({ ...retry, evidence: first.evidence }, withRetry(original))).toThrow(
    /report/,
  );

  expect(resolveReport(retry, withRetry({ ...original, title: "Retry" })).title).toBe("Retry");
});

/**
 * Require a task contract failure with the specified diagnostic.
 * @param observed - Result of checking the contract.
 * @param expected - Pattern identifying the failure.
 * @returns Nothing; a mismatch fails the test.
 */
function expectContractError(observed: Result.Result<unknown, unknown>, expected: RegExp) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      message: expect.stringMatching(expected),
    },
  });
}

/** Observe selection without making a claim or relying on the full result shape. */
function expectSelection(observed: ReturnType<typeof nextTask>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "a ready high priority issue precedes earlier work and ties keep backlog order",
  /** Both later issues have the same priority and no live dependencies. */
  function prioritizeReadyWork() {
    const live = fixture();

    for (const issue of live.slice(1)) {
      issue.blockedBy.nodes.pop();

      issue.labels.nodes.push({
        name: "priority:high",
      });
    }

    expectSelection(nextTask(tasks, map, live), {
      state: "ready",
      number: 2,
      remaining: 3,
    });
  },
);

/** Use a proposal as the last independent issue without changing the repository backlog. */
function proposalQueue() {
  /** Keep the task and its stable mapping in the same scope. */
  function proposeLast<T extends { id: string }>(entry: T) {
    if (entry.id !== "A-03") {
      return entry;
    }

    return {
      ...entry,
      scope: "proposal" as const,
    };
  }

  /** Preserve contract order for priority ties. */
  function contracts() {
    return tasks.map(proposeLast);
  }

  /** Align the proposal's source scope with its local contract. */
  function mappings() {
    return map.issues.map(proposeLast);
  }

  const live = fixture();

  const [first, second, proposal] = live;

  if (!first || !second || !proposal) {
    throw Error("Expected three fixture issues");
  }

  first.labels.nodes.push({
    name: "status:blocked",
  });

  proposal.labels.nodes = [
    {
      name: "scope:proposal",
    },
    {
      name: "priority:high",
    },
  ];

  proposal.blockedBy.nodes.pop();

  const local = {
    ...map,
    issues: mappings(),
  };

  /** Re-evaluate the current labels for every selection. */
  function select(...args: string[]) {
    return nextTask(contracts(), local, live, queueFilter(args, local));
  }

  return {
    select,
    first,
    second,
    proposal,
  };
}

test(
  "a direct selection ends at one issue and cannot bypass its prerequisites",
  /** Issue two depends on unfinished issue one, even though issue three is ready. */
  function selectOneIssue() {
    const { select, proposal } = proposalQueue();

    expectSelection(select("#2"), {
      state: "blocked",
      remaining: 1,
    });

    expectSelection(select("#3"), {
      state: "ready",
      number: 3,
      remaining: 1,
    });

    proposal.labels.nodes.push({
      name: "status:blocked",
    });

    expectSelection(select("#3"), {
      state: "blocked",
      remaining: 1,
    });
  },
);

test(
  "only an explicit batch approval admits a proposal to --all",
  /** Approval changes the expanded queue without changing the planned graph. */
  function limitProposalApproval() {
    const { select, proposal } = proposalQueue();

    expectSelection(select("--all"), {
      state: "blocked",
      remaining: 2,
    });

    proposal.labels.nodes.push({
      name: "proposal:approved",
    });

    expectSelection(select("--all"), {
      state: "ready",
      number: 3,
      remaining: 3,
    });

    expectSelection(select(), {
      state: "blocked",
      remaining: 2,
    });

    expectSelection(select("priority:high"), {
      state: "done",
      remaining: 0,
    });
  },
);

test(
  "a different filter or revoked approval never starts a second writer",
  /** A direct claim survives a restart and prevents matching and empty queues from advancing. */
  function protectActiveProposal() {
    const { select, second, proposal } = proposalQueue();

    second.blockedBy.nodes.pop();

    proposal.labels.nodes.push({
      name: "status:active",
    });

    expectSelection(select("#3"), {
      state: "resume",
      number: 3,
      remaining: 1,
    });

    expectSelection(select("--all"), {
      state: "blocked",
      activeIssue: 3,
      remaining: 2,
    });

    expectSelection(select("priority:low"), {
      state: "blocked",
      activeIssue: 3,
      remaining: 0,
    });

    second.labels.nodes.push({
      name: "status:active",
    });

    /** Multiple claims remain invalid even if only one matches the filter. */
    function competingClaims() {
      return select("#3");
    }

    expectContractError(Result.try(competingClaims), /Multiple active/);
  },
);

test(
  "a priority filter includes only explicitly labelled planned work",
  /** The higher ranked issue outside the filter cannot replace a blocked match. */
  function filterPriorities() {
    const { select, first, second } = proposalQueue();

    first.labels.nodes.push({
      name: "priority:high",
    });

    second.labels.nodes.push({
      name: "priority:low",
    });

    second.blockedBy.nodes.pop();

    expectSelection(select("priority:high"), {
      state: "blocked",
      remaining: 1,
    });

    expectSelection(select("priority:low"), {
      state: "ready",
      number: 2,
      remaining: 1,
    });

    second.labels.nodes.push({
      name: "priority:medium",
    });

    /** Ambiguous priorities make the selection unsafe. */
    function conflictingPriorities() {
      return select("priority:medium");
    }

    expectContractError(Result.try(conflictingPriorities), /Multiple priorities/);
  },
);

test(
  "milestone selection respects both the area mapping and the live milestone",
  /** Moving a planned issue invalidates the authorized batch. */
  function filterMilestones() {
    const { select, second } = proposalQueue();

    second.blockedBy.nodes.pop();

    expectSelection(select("milestone:A"), {
      state: "ready",
      remaining: 2,
      number: 2,
    });

    expectSelection(select("milestone:B"), {
      state: "done",
      remaining: 0,
    });

    second.milestone.number = 2;

    /** Reject drift instead of silently including the moved issue. */
    function movedIssue() {
      return select("milestone:A");
    }

    expectContractError(Result.try(movedIssue), /Milestone mismatch/);
  },
);

test(
  "unknown or combined selectors never fall back to the full queue",
  /** Reject invalid input before a GitHub read. */
  function rejectInvalidSelection() {
    for (const args of [
      ["#0"],
      ["#4"],
      ["#01"],
      ["milestone:ZZ"],
      ["priority:urgent"],
      ["--ALL"],
      ["#1", "--all"],
    ]) {
      /** Decode the same arguments as the CLI. */
      function parse() {
        return queueFilter(args, map);
      }

      expectContractError(Result.try(parse), /Expected|Unknown/);
    }
  },
);
