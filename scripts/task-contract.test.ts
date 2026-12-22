import { readFileSync } from "node:fs";
import { Schema, Result } from "effect";
import { expect, test } from "vitest";
import { queueFilter } from "./task-selection.ts";
import { queueRequest } from "./parallel-selection.ts";
import {
  Backlog,
  IssueMap,
  nextTask,
  validate,
  contractText,
  Reports,
  resolveReport,
} from "./task-contract.ts";

/** Parse JSON relative to the task documentation directory, propagating read and parse errors. */
const read = (path: string): unknown => JSON.parse(readFileSync(`docs/tasks/${path}.json`, "utf8"));

const source = Schema.decodeUnknownSync(Backlog)(read("backlog"));

const mapping = Schema.decodeUnknownSync(IssueMap)(read("github-issues"));

/** Copy the first three backlog tasks and clear their evidence. */
function prepareTasksWithoutEvidence() {
  const firstTasks = source.tasks.slice(0, 3);

  /** Return a task copy with an empty evidence list. */
  function copyTaskWithoutEvidence(t: NonNullable<typeof firstTasks>[number]) {
    return {
      ...t,
      evidence: [],
    };
  }

  return firstTasks.map(copyTaskWithoutEvidence);
}

const tasks = prepareTasksWithoutEvidence();

const map = {
  ...mapping,
  issues: mapping.issues.slice(0, 3),
};

const pageInfo = {
  hasNextPage: false,
};

/** Build open planned issues with dependencies on preceding issue numbers. */
function fixture() {
  /** Create an open issue with its task marker, planned label, and no subissues. */
  function buildPlannedIssue(i: NonNullable<typeof map.issues>[number]) {
    return {
      number: i.number,
      state: "OPEN" as const,
      body: `<!-- tessera-plan:${i.id} -->`,
      milestone: {
        number: 1,
      },
      labels: {
        nodes: [
          {
            name: "scope:planned",
          },
        ],
        pageInfo,
      },
      blockedBy: {
        nodes:
          i.number === 1
            ? []
            : [
                {
                  number: i.number - 1,
                },
              ],
        pageInfo,
      },
      subIssues: {
        nodes: Array<{
          /** Supply the GitHub issue number for each subissue. */
          number: number;
        }>(),
        pageInfo,
      },
    };
  }

  return map.issues.map(buildPlannedIssue);
}

/** Build completion scenarios or throw if the first task or issue is missing. */
function firstTaskFixture() {
  const [first, ...rest] = tasks;
  if (!first) {
    throw Error("Missing first task");
  }

  const live = fixture();

  const issue = live[0];
  if (!issue) {
    throw Error("Missing first issue");
  }

  const closed = [
    {
      ...issue,
      state: "CLOSED" as const,
    },
    ...live.slice(1),
  ];

  const revision = "a".repeat(40);

  /** Link a passing criterion to the verified revision and completion report. */
  function recordCriterionPass(acceptance_id: string) {
    return {
      acceptance_id,
      revision,
      result: "pass" as const,
      check: "fixture",
      artifact: "docs/reports.json#/A-01/01",
    };
  }

  /** Generate passing evidence for every acceptance criterion of the first task. */
  function buildPassingCriterionEvidence(criteria: readonly string[]) {
    return criteria.map(recordCriterionPass);
  }

  const completed = {
    ...first,
    verified_revision: revision,
    completion_report: "docs/reports.json#/A-01/01",
    evidence: buildPassingCriterionEvidence(first.acceptance_ids),
  };

  return {
    first,
    rest,
    live,
    issue,
    closed,
    completed,
  };
}

test(
  "a stale pass or closed issue cannot authorize a dependent task",
  /** A closed prerequisite unlocks dependent work only with current passing evidence. */
  function requireCurrentPrerequisiteEvidence() {
    const { rest, closed, completed } = firstTaskFixture();

    expectClosureAloneInsufficient(nextTask(tasks, map, closed).state, "blocked");

    expectStaleEvidenceBlocked(
      nextTask(
        [
          {
            ...completed,
            verified_revision: "b".repeat(40),
          },
          ...rest,
        ],
        map,
        closed,
      ).state,
      "blocked",
    );

    expectSecondTaskSelected(nextTask([completed, ...rest], map, closed), {
      id: "A-02",
    });
  },
);

/** Closing the prerequisite issue alone leaves dependent work blocked. */
function expectClosureAloneInsufficient(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** A revision mismatch keeps the dependent task blocked despite passing evidence. */
function expectStaleEvidenceBlocked(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Closing A-01 with matching evidence makes A-02 the next task. */
function expectSecondTaskSelected(observed: ReturnType<typeof nextTask>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "resume the active claim before selecting another task",
  /** An active claim takes priority over selecting a new task. */
  function resumeActiveClaimFirst() {
    const { rest, live, issue, completed } = firstTaskFixture();

    issue.labels.nodes.push({
      name: "status:active",
    });

    expectFirstTaskResumed(nextTask([completed, ...rest], map, live), {
      state: "resume",
      id: "A-01",
    });
  },
);

/** Task selection resumes the active claim on A-01 despite its completion evidence. */
function expectFirstTaskResumed(observed: ReturnType<typeof nextTask>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "validate the report path and exclude evidence from the contract digest",
  /** Validation rejects invalid report paths, and contract text reflects titles but not evidence. */
  function validateReportsAndContractText() {
    const { first, rest, completed } = firstTaskFixture();

    /** Validate a completed task that points to a directory instead of a report. */
    function validateDirectoryAsReport() {
      return validate(
        [
          {
            ...completed,
            completion_report: "core/",
          },
          ...rest,
        ],
        map,
      );
    }

    expectContractError(Result.try(validateDirectoryAsReport), /report/);

    const original = contractText({
      ...source,
      tasks: [first],
    });

    const withEvidence = contractText({
      ...source,
      tasks: [completed],
    });

    const retitled = contractText({
      ...source,
      tasks: [
        {
          ...first,
          title: "Changed",
        },
      ],
    });

    expectOnlyTitleChangesContract(withEvidence, retitled, original);
  },
);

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

/** The title contributes to the digest input; completion evidence does not. */
function expectOnlyTitleChangesContract(withEvidence: string, retitled: string, original: string) {
  expect(withEvidence).toBe(original);
  expect(retitled).not.toBe(original);
}

test(
  "a live proposal cannot be a release prerequisite",
  /** Task selection rejects a live release dependency on a proposal. */
  function rejectProposalPrerequisite() {
    const live = fixture();

    live[0]?.blockedBy.nodes.push({
      number: 3,
    });

    /** Place a task or its issue mapping outside the planned queue. */
    function asProposal<Entry extends object>(entry: Entry) {
      return {
        ...entry,
        scope: "proposal" as const,
      };
    }

    /** Attempt selection with proposed task A-03 blocking A-01 through live issue dependencies. */
    function selectWithProposalBlocker() {
      /** Assign proposal scope to A-03 and leave all other tasks unchanged. */
      function markThirdTaskProposed(t: NonNullable<typeof tasks>[number]) {
        return t.id === "A-03" ? asProposal(t) : t;
      }

      /** Assign proposal scope to the task corresponding to the new dependency. */
      function proposeThirdTask() {
        return tasks.map(markThirdTaskProposed);
      }

      /** Assign proposal scope to issue 3 and leave other mappings unchanged. */
      function markThirdIssueProposed(i: NonNullable<typeof map.issues>[number]) {
        return i.number === 3 ? asProposal(i) : i;
      }

      /** Rebuild the issue mapping with issue 3 marked as a proposal. */
      function alignProposalIssueMapping() {
        return map.issues.map(markThirdIssueProposed);
      }

      return nextTask(
        proposeThirdTask(),
        {
          ...map,
          issues: alignProposalIssueMapping(),
        },
        live,
      );
    }

    expectContractError(Result.try(selectWithProposalBlocker), /Proposal/);
  },
);

test(
  "use live dependencies, skip a blocked task and resume a claim",
  /** Task selection follows live dependencies, skips blocked work, and resumes the active claim. */
  function resumeUnblockedClaim() {
    const live = fixture();

    live[0]?.labels.nodes.push({
      name: "status:blocked",
    });

    live[2]?.blockedBy.nodes.pop();

    live[2]?.labels.nodes.push({
      name: "status:active",
    });

    expectThirdTaskResumed(nextTask(tasks, map, live), {
      state: "resume",
      id: "A-03",
    });
  },
);

/** Removing A-03's live dependency lets its active claim resume while A-01 remains blocked. */
function expectThirdTaskResumed(observed: ReturnType<typeof nextTask>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "reject a parent completion cycle or mismatched task IDs",
  /** Task selection rejects completion cycles, and validation rejects incomplete issue mappings. */
  function rejectCyclesAndMappingGaps() {
    const live = fixture();

    live[0]?.subIssues.nodes.push({
      number: 2,
    });

    /** Attempt task selection with issue 1 blocking its own subissue, issue 2. */
    function selectWithCompletionCycle() {
      return nextTask(tasks, map, live);
    }

    expectContractError(Result.try(selectWithCompletionCycle), /cycle/);

    /** Validate all three tasks after removing the first issue mapping. */
    function validateIncompleteIssueMap() {
      return validate(tasks, {
        ...map,
        issues: map.issues.slice(1),
      });
    }

    expectContractError(Result.try(validateIncompleteIssueMap), /mapping/);
  },
);

test(
  "a report must match the selected version, revision and every criterion",
  /** Report resolution requires the selected version, matching revision, and evidence for every criterion. */
  function requireMatchingCompletionReport() {
    const reports = Schema.decodeUnknownSync(Reports)(read("../reports"));

    const first = source.tasks[0];

    const original = resolveReport(first, reports);

    const pointer = "docs/reports.json#/A-01/02";

    /** Copy one evidence record and replace its artifact reference with the retry report. */
    function linkEvidenceToRetry(e: NonNullable<typeof first.evidence>[number]) {
      return {
        ...e,
        artifact: pointer,
      };
    }

    /** Point all evidence for the first task to report version 02. */
    function retargetRetryEvidence() {
      return first.evidence.map(linkEvidenceToRetry);
    }

    const retry = {
      ...first,
      completion_report: pointer,
      evidence: retargetRetryEvidence(),
    };

    /** Look up A-01 report version 02 in the original report collection. */
    function findRetryInOriginalReports() {
      return resolveReport(retry, reports);
    }

    expectContractError(Result.try(findRetryInOriginalReports), /report/);

    /** Pair A-01's original version 01 with the supplied report as version 02. */
    const withRetry = (report: typeof original) => ({
      "A-01": {
        "01": original,
        "02": report,
      },
    });

    /** Attempt to resolve report version 02 after replacing its revision. */
    function resolveRetryWithDifferentRevision() {
      return resolveReport(
        retry,
        withRetry({
          ...original,
          revision: "b".repeat(40),
        }),
      );
    }

    expectContractError(Result.try(resolveRetryWithDifferentRevision), /report/);

    /** Attempt to resolve report version 02 with no recorded criteria. */
    function resolveReportWithoutCriteria() {
      return resolveReport(
        retry,
        withRetry({
          ...original,
          criteria: {},
        }),
      );
    }

    expectContractError(Result.try(resolveReportWithoutCriteria), /report/);

    /** Try resolving version 02 while retaining evidence references to the original report. */
    function resolveRetryWithOriginalEvidence() {
      return resolveReport(
        {
          ...retry,
          evidence: first.evidence,
        },
        withRetry(original),
      );
    }

    expectContractError(Result.try(resolveRetryWithOriginalEvidence), /report/);

    expectRetryReportTitle(
      resolveReport(
        retry,
        withRetry({
          ...original,
          title: "Retry",
        }),
      ).title,
      "Retry",
    );
  },
);

/** Report resolution returns the title Retry from A-01 version 02. */
function expectRetryReportTitle(observed: string, expected: string) {
  expect(observed).toBe(expected);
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

/** Remove live blockers to model three separately actionable issues. */
function parallelFixture() {
  const live = fixture();

  for (const issue of live) {
    issue.blockedBy.nodes.length = 0;
  }

  return live;
}

/** Check the complete ordered set of assignments, including omitted conflicts. */
function expectLeads(observed: unknown, expected: object[]) {
  expect(observed).toMatchObject({
    lanes: expected,
  });
}

test(
  "parallel selection reserves disjoint outputs and names leads after their modules",
  /** Both earlier tasks own core; the higher priority claim must win. */
  function selectDisjointOutputs() {
    const live = parallelFixture();

    live[1]?.labels.nodes.push({
      name: "priority:high",
    });

    const selected = nextTask(tasks, map, live, undefined, {
      limit: 3,
      owned: [],
    });

    expectLeads(selected, [
      {
        lead: "lead-core-2",
        state: "ready",
        number: 2,
      },
      {
        lead: "lead-docs-3",
        state: "ready",
        number: 3,
      },
    ]);
  },
);

/** Select from a fresh snapshot through the same arguments as the CLI. */
function preview(live: ReturnType<typeof fixture>, args: string[], contracts = tasks) {
  const { matches, parallel } = queueRequest(args, map, 8);

  return nextTask(contracts, map, live, matches, parallel);
}

test(
  "parallel selection respects the full live graph and never widens a priority filter",
  /** An active prerequisite cannot release the task behind it. */
  function preserveDependencies() {
    const live = fixture();

    live[1]?.labels.nodes.push({
      name: "priority:high",
    });

    expectLeads(preview(live, ["--parallel", "auto"]), [
      {
        number: 1,
      },
    ]);

    expectSelection(preview(live, ["priority:high", "--parallel", "2"]), {
      state: "blocked",
      remaining: 1,
      lanes: [],
    });

    expectSelection(preview(live, ["priority:low", "--parallel", "2"]), {
      state: "done",
      remaining: 0,
      lanes: [],
    });
  },
);

test(
  "owned work resumes before priority and refills only spare disjoint capacity",
  /** A previously issued name must survive a change in rank. */
  function resumeAndRefill() {
    const live = parallelFixture();

    live[2]?.labels.nodes.push({
      name: "status:active",
    });

    const args = ["--parallel", "2", "--owned", "3"];

    expectLeads(preview(live, args), [
      {
        lead: "lead-docs-3",
        state: "resume",
      },
      {
        lead: "lead-core-1",
        state: "ready",
      },
    ]);

    live[0]?.labels.nodes.push({
      name: "status:active",
    });

    expectLeads(preview(live, ["--parallel", "2", "--owned", "3,1"]), [
      {
        number: 1,
        state: "resume",
      },
      {
        number: 3,
        state: "resume",
      },
    ]);
  },
);

test(
  "missing, foreign, filtered, conflicting or newly blocked claims stop the entire batch",
  /** Never adopt a live claim merely because it matches the selector. */
  function reconcileClaims() {
    const live = parallelFixture();

    /** Read this snapshot again after each change of ownership. */
    function resume() {
      return preview(live, ["--parallel", "2", "--owned", "1"]);
    }

    expectContractError(Result.try(resume), /Reconcile/);

    live[0]?.labels.nodes.push({
      name: "status:active",
    });

    /** A clean start must have no existing claims. */
    function start() {
      return preview(live, ["--parallel", "2"]);
    }

    /** Priority drift removes the claim from the requested set. */
    function filtered() {
      return preview(live, ["priority:low", "--parallel", "2", "--owned", "1"]);
    }

    expectContractError(Result.try(start), /Reconcile/);
    expectContractError(Result.try(filtered), /Reconcile/);

    live[1]?.labels.nodes.push({
      name: "status:active",
    });

    /** A pair with overlapping outputs cannot resume even under the same controller. */
    function both() {
      return preview(live, ["--parallel", "2", "--owned", "1,2"]);
    }

    expectContractError(Result.try(resume), /Reconcile/);
    expectContractError(Result.try(both), /overlapping/);

    live[1]?.labels.nodes.push({
      name: "status:blocked",
    });

    expectContractError(Result.try(both), /Reconcile/);
  },
);

/** Change only the second task's production output. */
function withOutput(path: string) {
  /** Retain the report pointer required by the contract. */
  function replaceSecond(task: (typeof tasks)[number], index: number) {
    if (index !== 1) {
      return task;
    }

    return {
      ...task,
      outputs: [path, `docs/reports.json#/${task.id}`] as const,
    };
  }

  return tasks.map(replaceSecond);
}

test(
  "directory reservations distinguish siblings, aliases and unbounded output patterns",
  /** Disjoint module roots can fill all three lanes. */
  function reserveOutputs() {
    const live = parallelFixture();
    const args = ["--all", "--parallel", "auto"];

    for (const path of ["CORE/worker.ts", "api/../core/x.ts", "*.ts", "/other/file"]) {
      expectLeads(preview(live, args, withOutput(path)), [
        {
          number: 1,
        },
        {
          number: 3,
        },
      ]);
    }

    expectLeads(preview(live, args, withOutput("core-client/worker.ts")), [
      {
        number: 1,
      },
      {
        lead: "lead-core-client-2",
      },
      {
        number: 3,
      },
    ]);
  },
);

test(
  "auto reports a numeric checkpoint limit even when only one task is ready",
  /** Reuse the saved limit after both a drop and a rise in CPU availability. */
  function stableLimit() {
    const selected = preview(fixture(), ["--parallel", "auto"]);

    expectSelection(selected, {
      limit: 3,
      lanes: [
        {
          number: 1,
        },
      ],
    });

    if (!("limit" in selected)) {
      throw Error("Missing checkpoint limit");
    }

    const args = ["--parallel", String(selected.limit), "--owned", "1,3"];

    for (const processors of [1, 16]) {
      const resumed = queueRequest(args, map, processors);

      expectCapacity(resumed.parallel?.limit, 3);
    }
  },
);

/** Compare the resolved capacity with the original checkpoint. */
function expectCapacity(actual: number | undefined, expected: number | undefined) {
  expect(actual).toBe(expected);
}

test(
  "parallel limits are bounded and ambiguous requests fail before contacting GitHub",
  /** Reserve a processor where possible and keep the serial parser intact. */
  function parseParallel() {
    expectCapacity(queueRequest([], map, 8).parallel?.limit, undefined);
    expectCapacity(queueRequest(["--parallel", "auto"], map, 1).parallel?.limit, 1);
    expectCapacity(queueRequest(["--parallel", "auto"], map, 12).parallel?.limit, 3);
    expectCapacity(queueRequest(["milestone:A", "--parallel", "4"], map, 2).parallel?.limit, 4);

    for (const invalid of [
      "#1 --parallel 2",
      "--parallel",
      "--parallel 0",
      "--parallel 5",
      "--parallel 01",
      "--parallel auto --all",
      "--parallel auto --owned 1",
      "--parallel 1 --parallel 1",
      "--owned 1",
      "--parallel 2 --owned 1,1",
      "--parallel 2 --owned 1,02",
      "--parallel 1 --owned 1,2",
      "--parallel 2 --owned 9007199254740993",
    ]) {
      /** Parse the entire command, including excess arguments. */
      function parse() {
        return queueRequest(invalid.split(" "), map, 8);
      }

      expectContractError(Result.try(parse), /Expected|Invalid|direct issue/);
    }
  },
);

/** Use a proposal as the last independent issue without changing the repository backlog. */
function proposalQueue() {
  /** Keep the task and its stable mapping in the same scope. */
  function proposeLast<T extends Pick<(typeof tasks)[number], "id">>(entry: T) {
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

  /** Fail the setup clearly if the fixture has fewer issues than the scenario needs. */
  function issueAt(index: number) {
    const issue = live[index];

    if (!issue) {
      throw Error("Expected three fixture issues");
    }

    return issue;
  }

  const first = issueAt(0);

  const second = issueAt(1);

  const proposal = issueAt(2);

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
  "a second task starts beside an active one only if the owner approved both",
  /** Each task of the pair keeps its own claim, and no third task can join them. */
  function allowApprovedPair() {
    const { select, first, second, proposal } = proposalQueue();

    first.labels.nodes.pop();

    first.labels.nodes.push({
      name: "status:active",
    });

    const held = {
      state: "blocked",
      activeIssue: 1,
      remaining: 1,
    };

    expectSelection(select("#3"), held);

    first.labels.nodes.push({
      name: "parallel:approved",
    });

    expectSelection(select("#3"), held);

    proposal.labels.nodes.push({
      name: "parallel:approved",
    });

    expectSelection(select("#3"), {
      state: "ready",
      number: 3,
      remaining: 1,
    });

    proposal.labels.nodes.push({
      name: "status:active",
    });

    for (const number of [1, 3]) {
      expectSelection(select(`#${number}`), {
        state: "resume",
        number,
        remaining: 1,
      });
    }

    second.blockedBy.nodes.pop();

    second.labels.nodes.push({
      name: "parallel:approved",
    });

    expectSelection(select("#2"), held);

    second.labels.nodes.push({
      name: "status:active",
    });

    /** Three approved claims are still one too many. */
    function thirdClaim() {
      return select("#3");
    }

    expectContractError(Result.try(thirdClaim), /Multiple active/);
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
