import { Result } from "effect";
import { expect, it } from "vitest";
import { artifactReference, type EngineeringSnapshot } from "./artifacts.ts";
import { engineeringRoute } from "./engineering.ts";
import { expectRejection, expectRouteError } from "./route-assertions.ts";
import {
  appendStage,
  observationId,
  type StageRequest,
  candidate,
  type Candidate,
  criteria,
  provide,
  start,
  testing,
} from "./engineering-fixture.ts";

/**
 * Require a ready handoff before attaching a receipt to this history.
 * @param observed - The decision returned for the preceding snapshot.
 * @param expected - Fields required on the requested stage.
 * @returns Narrows the observed decision to a request that can receive an artifact.
 */
function expectStage(
  observed: ReturnType<typeof engineeringRoute>,
  expected: object,
): asserts observed is StageRequest {
  expect(observed.status).toBe("ready");

  expect(observed).toMatchObject(expected);
}

const requirements = {
  _tag: "requirements",
  goals: ["Recover work"],
  exclusions: ["Publishing"],
  criteria,
};

const research = {
  _tag: "research",
  observations: [
    {
      source: "trace:42",
      observation: "The worker can exit after sending",
    },
  ],
  uncertainties: ["Remote state"],
  missingEvidence: [],
};

const specification = {
  _tag: "specification",
  proposals: [
    {
      document: "REQ",
      change: "Specify delivery recovery",
    },
  ],
};

const architecture = {
  _tag: "architecture",
  design: "Read the journal",
  compatibility: ["v1"],
  decisions: ["ADR"],
};

const first = {
  id: "restore",
  dependsOn: [],
  verify: ["resume"],
};

const second = {
  id: "deduplicate",
  dependsOn: [first.id],
  verify: ["once"],
};

const planning = {
  _tag: "planning",
  tasks: [first, second],
};

const original = candidate("Resume from the journal");

const repaired = candidate("Resume without a second send");

/** Create a development record defaulting to the original candidate and a non-sensitive requirement change. */
function development(candidate = original, securitySensitive = false) {
  const changes = [
    {
      id: "REQ",
      securitySensitive,
    },
  ];

  return {
    _tag: "development",
    candidate,
    changes,
  };
}

/** Record a documentation update for the requirement, defaulting to the original candidate. */
function documentation(candidate = original) {
  return {
    _tag: "documentation",
    candidate,
    updates: ["REQ"],
  };
}

/** Create a role-specific approval without findings, defaulting to the original candidate. */
function review(
  role:
    /** Assign ownership of the candidate's approval to the code reviewer. */
    | "code"
    /** Assign ownership of the candidate's approval to the security reviewer. */
    | "security",
  candidate = original,
) {
  return {
    _tag: "review",
    role,
    candidate,
    ownerId: `${role}-reviewer`,
    decision: "approve",
    findings: [],
  };
}

/** The decision must include only the blocked status and the expected reason. */
function expectBlock(observed: ReturnType<typeof engineeringRoute>, expected: string) {
  expect(observed).toEqual({
    status: "blocked",
    reason: expected,
  });
}

/** Advance the supplied or default workflow through requirements and development. */
function implemented(initial = start()) {
  return provide(initial, requirements, development());
}

/** Record a failed test for the candidate and specified criterion. */
function failed(snapshot: EngineeringSnapshot, candidate: Candidate, id: string) {
  return provide(snapshot, testing(candidate, id));
}

it(
  "bind every stage to checked harness outputs and issue a per-criterion acceptance",
  /** The workflow links verified stage outputs and records acceptance evidence for each criterion. */
  function traceAcceptanceToStageOutputs() {
    const initial = start({
      preparation: ["research", "requirements", "specification", "architecture", "planning"],
      documentation: true,
    });

    const ready = provide(initial, research, requirements, specification, architecture, planning);

    const built = provide(ready, development(original, true), documentation());

    const checked = provide(built, testing(original), review("code"));

    const securityRequest = engineeringRoute(checked);

    expectStage(securityRequest, {
      status: "ready",
      stage: "review",
      role: "security",
      candidate: original,
      input: checked.history.at(-1)?.output,
    });

    const completed = appendStage(checked, securityRequest, review("security"));

    const decision = engineeringRoute(completed);

    /** Extract the output from one recorded stage handoff. */
    function stageOutput({ output }: NonNullable<typeof completed.history>[number]) {
      return output;
    }

    /** Collect every stage output in history order for the acceptance record. */
    function collectAcceptanceInputs() {
      return completed.history.map(stageOutput);
    }

    expectAcceptanceEvidence(decision, {
      status: "accepted",
      artifact: {
        schemaVersion: 1,
        _tag: "acceptance",
        candidate: original,
        revision: original.revision,
        criteria: [
          {
            criterion: "resume",
            status: "passed",
            samples: [`${original.inputs}-resume`],
          },
          {
            criterion: "once",
            status: "passed",
            samples: [`${original.inputs}-once`],
          },
        ],
        inputs: collectAcceptanceInputs(),
      },
    });

    expectRestoredAcceptance(engineeringRoute(JSON.parse(JSON.stringify(completed))), decision);

    /** Append earlier stage history and reroute the completed workflow. */
    function replayCompletedStages() {
      return engineeringRoute({
        ...completed,
        history: [...completed.history, ...checked.history],
      });
    }

    expectRejection(Result.try(replayCompletedStages), "Failure");
  },
);

/** Acceptance records the candidate, revision, passing samples for each criterion, and all stage outputs. */
function expectAcceptanceEvidence(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Restoring the completed workflow from JSON preserves the entire acceptance decision. */
function expectRestoredAcceptance(
  observed: ReturnType<typeof engineeringRoute>,
  expected: unknown,
) {
  expect(observed).toEqual(expected);
}

it(
  "reorder optional stages or omit them without dropping mandatory gates",
  /** Reordering or omitting optional stages preserves mandatory testing and code review. */
  function reorderOptionalStages() {
    const initial = start({
      preparation: ["requirements", "architecture", "research"],
    });

    const planned = provide(initial, requirements, architecture, research);

    const developmentRequest = engineeringRoute(planned);

    expectStage(developmentRequest, {
      stage: "development",
      revision: initial.plan.base,
    });

    const minimal = implemented();

    const testRequest = engineeringRoute(minimal);

    expectStage(testRequest, {
      stage: "testing",
    });

    const checked = appendStage(minimal, testRequest, testing(original));

    const codeRequest = engineeringRoute(checked);

    expectStage(codeRequest, {
      stage: "review",
      role: "code",
    });

    const approved = appendStage(checked, codeRequest, review("code"));

    expectMinimalWorkflowAcceptance(engineeringRoute(approved).status, "accepted");

    const skipped = appendStage(minimal, testRequest, review("code"));

    /** Route a workflow that goes directly from development to code review. */
    function routeWithoutTesting() {
      return engineeringRoute(skipped);
    }

    expectRouteError(Result.try(routeWithoutTesting), "Unexpected engineering stage");
  },
);

/** The minimal workflow accepts the candidate after code approval. */
function expectMinimalWorkflowAcceptance(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "keep the review outstanding when the work of the implementer reviewed the change",
  /** A review reported under the development stage's operation or producer does not count. */
  function keepReviewOutstanding() {
    const checked = provide(implemented(), testing(original));

    const codeRequest = engineeringRoute(checked);

    expectStage(codeRequest, {
      stage: "review",
      role: "code",
    });

    const approved = appendStage(checked, codeRequest, review("code"));

    /** Require the recorded handoff that a refused case copies from. */
    function requiredHandoff(value: (typeof approved.history)[number] | undefined) {
      if (!value) {
        throw Error("Missing handoff");
      }

      return value;
    }

    const developmentHandoff = requiredHandoff(checked.history[1]);

    const reviewHandoff = requiredHandoff(approved.history.at(-1));

    /** Replay the correct review after replacing fields of its output. */
    function replayReview(change: Partial<typeof reviewHandoff.output>) {
      return engineeringRoute({
        ...approved,
        history: [
          ...checked.history,
          {
            artifact: reviewHandoff.artifact,
            output: {
              ...reviewHandoff.output,
              ...change,
            },
          },
        ],
      });
    }

    /** Report the review under the operation of the development stage. */
    function reviewUnderDevelopmentOperation() {
      return replayReview({
        operationId: developmentHandoff.output.operationId,
      });
    }

    expectRouteError(Result.try(reviewUnderDevelopmentOperation), "Repeated operation");

    /** Report the review as the producer of the development stage. */
    function reviewAsDevelopmentProducer() {
      return replayReview({
        producer: developmentHandoff.output.producer,
      });
    }

    expectRouteError(Result.try(reviewAsDevelopmentProducer), "Stale stage output");

    expectMinimalWorkflowAcceptance(engineeringRoute(approved).status, "accepted");
  },
);

it(
  "reject malformed artifacts, ambiguous checks and invalid routes before use",
  /** Validation rejects malformed artifacts, duplicate criteria, and invalid workflow plans. */
  function rejectInvalidEngineeringInputs() {
    /** Request an artifact reference for research without observations. */
    function referenceEmptyResearch() {
      return artifactReference({
        ...research,
        observations: [],
      });
    }

    expectRejection(Result.try(referenceEmptyResearch), "Failure");

    /** Request a reference for requirements marked as approved. */
    function referenceApprovedRequirements() {
      return artifactReference({
        ...requirements,
        approved: true,
      });
    }

    expectRejection(Result.try(referenceApprovedRequirements), "Failure");

    /** Request a development reference for an unknown change without a security sensitivity flag. */
    function referenceUnknownChange() {
      return artifactReference({
        ...development(),
        changes: [
          {
            id: "unknown",
          },
        ],
      });
    }

    expectRejection(Result.try(referenceUnknownChange), "Failure");

    const { plan } = start();

    /** Route a workflow whose only preparation stage is planning. */
    function routePlanningAlone() {
      return engineeringRoute(
        start({
          preparation: ["planning"],
        }),
      );
    }

    expectRouteError(Result.try(routePlanningAlone), "Missing requirements");

    /** Route a plan that lists its first check twice. */
    function routeDuplicateChecks() {
      return engineeringRoute(
        start({
          checks: [plan.checks[0], plan.checks[0]],
        }),
      );
    }

    expectRouteError(Result.try(routeDuplicateChecks), "Duplicate criterion");

    /** Route a workflow with a limit of nine corrections. */
    function routeNineCorrectionPlan() {
      return engineeringRoute(
        start({
          maxRework: 9,
        }),
      );
    }

    expectRejection(Result.try(routeNineCorrectionPlan), "Failure");

    /** Route a plan that repeats requirements during preparation. */
    function routeRepeatedRequirements() {
      return engineeringRoute(
        start({
          preparation: ["requirements", "requirements"],
        }),
      );
    }

    expectRejection(Result.try(routeRepeatedRequirements), "Failure");
  },
);

it(
  "block weakened criteria and plans with missing checks or forward dependencies",
  /** Routing blocks weakened criteria, missing checks, duplicate tasks, and tasks preceding their prerequisites. */
  function blockInvalidTaskPlans() {
    const weaker = {
      ...requirements,
      criteria: criteria.slice(1),
    };

    expectBlock(engineeringRoute(provide(start(), weaker) satisfies EngineeringSnapshot), "Plan");

    const initial = start({
      preparation: ["requirements", "planning"],
    });

    const prepared = provide(initial, requirements);

    for (const tasks of [[second, first], [first], [first, first, second]]) {
      expectBlock(
        engineeringRoute(
          provide(prepared, {
            ...planning,
            tasks,
          }) satisfies EngineeringSnapshot,
        ),
        "Plan",
      );
    }
  },
);

it(
  "bind documentation to the captured change set including edits at the same revision",
  /** Routing blocks mismatched documentation and candidate edits even when the revision stays unchanged. */
  function bindDocumentationToChanges() {
    const built = implemented(
      start({
        documentation: true,
      }),
    );

    expectBlock(
      engineeringRoute(provide(built, documentation(repaired)) satisfies EngineeringSnapshot),
      "Candidate",
    );

    expectBlock(
      engineeringRoute(
        provide(built, {
          ...documentation(),
          updates: ["other"],
        }) satisfies EngineeringSnapshot,
      ),
      "Documentation",
    );

    expectBlock(
      engineeringRoute({
        ...built,
        current: repaired,
      } satisfies EngineeringSnapshot),
      "Candidate",
    );
  },
);

it(
  "give rework the failed check and its receipt, then require fresh docs, tests and review",
  /** Rework receives the failed criterion and receipt, then requires new documentation, tests, and reviews. */
  function requireFreshReworkEvidence() {
    const initial = start({
      documentation: true,
    });

    const built = provide(initial, requirements, development(original, true), documentation());

    const rework = failed(built, original, "once");

    const next = engineeringRoute(rework);

    expectStage(next, {
      status: "ready",
      stage: "development",
      failed: ["once"],
      candidate: original,
      input: rework.history.at(-1)?.output,
    });

    expectClonedReworkRoute(engineeringRoute(structuredClone(rework)), next);

    const changed = appendStage(rework, next, development(repaired));

    const documentationRequest = engineeringRoute(changed);

    expectStage(documentationRequest, {
      stage: "documentation",
      candidate: repaired,
    });

    const documented = appendStage(changed, documentationRequest, documentation(repaired));

    const testRequest = engineeringRoute(documented);

    expectStage(testRequest, {
      stage: "testing",
    });

    const staleTests = appendStage(documented, testRequest, testing(original));

    expectBlock(engineeringRoute(staleTests), "Evidence");

    const checked = appendStage(documented, testRequest, testing(repaired));

    const codeRequest = engineeringRoute(checked);

    expectStage(codeRequest, {
      stage: "review",
      role: "code",
    });

    const staleReview = appendStage(checked, codeRequest, review("code", original));

    expectBlock(engineeringRoute(staleReview), "Candidate");

    const reviewed = appendStage(checked, codeRequest, review("code", repaired));

    const securityRequest = engineeringRoute(reviewed);

    expectStage(securityRequest, {
      stage: "review",
      role: "security",
    });

    const accepted = appendStage(reviewed, securityRequest, review("security", repaired));

    expectRepairedCandidateAccepted(engineeringRoute(accepted), {
      status: "accepted",
      artifact: {
        candidate: repaired,
      },
    });
  },
);

/** Cloning the rework snapshot preserves the next development decision. */
function expectClonedReworkRoute(observed: ReturnType<typeof engineeringRoute>, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The acceptance record names the repaired candidate after security approval. */
function expectRepairedCandidateAccepted(
  observed: ReturnType<typeof engineeringRoute>,
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

it(
  "collapse exact replays without counting one trial twice",
  /** The workflow counts exact replays once and still requires the reconnect trial. */
  function deduplicateTrialReplays() {
    const { checks } = start().plan;
    const [resume, once] = checks;
    if (!once) {
      throw Error("Missing check");
    }

    const initial = start({
      checks: [
        {
          ...resume,
          trials: ["restart", "reconnect"],
        },
        once,
      ],
    });

    const built = implemented(initial);

    const { records } = testing(original);

    const [restart] = records;
    if (!restart) {
      throw Error("Missing restart");
    }

    const replay = {
      _tag: "testing",
      records: [...records, restart],
    };

    expectBlock(engineeringRoute(provide(built, replay) satisfies EngineeringSnapshot), "Evidence");

    const reconnect = {
      ...restart,
      trial: "reconnect",
      observation: "new-connection",
    };

    const complete = {
      ...replay,
      records: [...replay.records, reconnect],
    };

    const reviewed = provide(built, complete, review("code"));

    expectDistinctTrialSamples(engineeringRoute(reviewed), {
      status: "accepted",
      artifact: {
        criteria: [
          {
            criterion: "resume",
            samples: [restart.observation, "new-connection"],
          },
          {
            criterion: "once",
            status: "passed",
          },
        ],
      },
    });
  },
);

/** Acceptance lists restart and reconnect samples once each and marks deduplication as passed. */
function expectDistinctTrialSamples(
  observed: ReturnType<typeof engineeringRoute>,
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

it(
  "do not relabel an earlier observation as a fresh result after rework",
  /** Routing rejects earlier observation identifiers presented as fresh evidence after rework. */
  function rejectReusedObservations() {
    const rework = failed(implemented(), original, "once");

    const changed = provide(rework, development(repaired));

    /** Assign the original candidate's observation identifiers to the repaired candidate's test records. */
    function reuseOriginalObservationIdentifiers() {
      const repairRecords = testing(repaired).records;

      /** Give this record an observation identifier combining the original inputs and its criterion. */
      function assignOriginalObservationIdentifier(
        record: NonNullable<typeof repairRecords>[number],
      ) {
        return {
          ...record,
          observation: observationId(original, record.criterion),
        };
      }

      return repairRecords.map(assignOriginalObservationIdentifier);
    }

    const records = reuseOriginalObservationIdentifiers();

    const reused = provide(changed, {
      _tag: "testing",
      records,
    });

    /** Route the repaired candidate with observation identifiers from the original tests. */
    function routeReusedObservations() {
      return engineeringRoute(reused);
    }

    expectRouteError(Result.try(routeReusedObservations), "Conflicting observation identity");
  },
);

it(
  "stop at zero or one correction and reject a reused workspace snapshot",
  /** The workflow blocks repeated workspace snapshots and enforces limits of zero or one correction. */
  function enforceReworkLimits() {
    const disabled = implemented(
      start({
        maxRework: 0,
      }),
    );

    const failure = failed(disabled, original, "resume") satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(failure), "Limit");

    const rework = failed(implemented(), original, "once");

    const repeated = provide(rework, development()) satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(repeated), "Repeated");

    const changed = provide(rework, development(repaired));

    const exhausted = failed(changed, repaired, "resume") satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(exhausted), "Limit");
  },
);

it(
  "stop a cycle of failed criteria with capacity left",
  /** Routing blocks a recurring criterion failure despite remaining correction attempts. */
  function stopRecurringCriterionFailures() {
    const initial = start({
      maxRework: 8,
    });

    const firstFailure = failed(implemented(initial), original, "once");

    const secondFailure = failed(provide(firstFailure, development(repaired)), repaired, "resume");

    const third = candidate("Resume once");

    const thirdAttempt = provide(secondFailure, development(third));

    const cycle = failed(thirdAttempt, third, "once") satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(cycle), "Repeated");
  },
);

it(
  "reject swapped, changed or stale receipts and replay under a different plan",
  /** Replay fails when stage receipts conflict with operations, revisions, artifacts, requirements, or plans. */
  function rejectMismatchedReceipts() {
    const snapshot = implemented();

    const [requirementsEntry, developmentEntry] = snapshot.history;

    /** Require both handoffs before testing receipt replay. */
    function requiredHandoff(value: typeof requirementsEntry) {
      if (!value) {
        throw Error("Missing handoffs");
      }

      return value;
    }

    const requirementsHandoff = requiredHandoff(requirementsEntry);

    const developmentHandoff = requiredHandoff(developmentEntry);

    /** Replay development with the supplied output, defaulting to the recorded artifact. */
    function replay(output: unknown, artifact: unknown = developmentHandoff.artifact) {
      return engineeringRoute({
        ...snapshot,
        history: [
          requirementsHandoff,
          {
            artifact,
            output,
          },
        ],
      });
    }

    /** Replay development using the requirements stage's output. */
    function reuseRequirementsReceipt() {
      return replay(requirementsHandoff.output);
    }

    expectRouteError(Result.try(reuseRequirementsReceipt), "Repeated operation");

    /** Replay development after replacing the receipt's revision with the original candidate's revision. */
    function replayChangedRevision() {
      return replay({
        ...developmentHandoff.output,
        revision: original.revision,
      });
    }

    expectRouteError(Result.try(replayChangedRevision), "Stale stage output");

    /** Replay the original development receipt with the repaired candidate's artifact. */
    function replayRepairedArtifact() {
      return replay(developmentHandoff.output, development(repaired));
    }

    expectRouteError(Result.try(replayRepairedArtifact), "Changed stage artifact");

    const other = provide(start(), {
      ...requirements,
      goals: ["Changed"],
    });

    /** Replay the original development handoff against requirements with changed goals. */
    function replayAfterGoalChange() {
      return engineeringRoute({
        ...snapshot,
        history: [...other.history, developmentHandoff],
      });
    }

    expectRouteError(Result.try(replayAfterGoalChange), "Stale stage output");

    /** Route the existing history under a plan that requires security review. */
    function replayUnderSecurityPlan() {
      return engineeringRoute({
        ...snapshot,
        plan: start({
          securityReview: true,
        }).plan,
      });
    }

    expectRouteError(Result.try(replayUnderSecurityPlan), "Stale stage output");
  },
);

it(
  "require the configured security role even on an ordinary change",
  /** Configured security review blocks ordinary changes on rejection or blocking findings. */
  function requireConfiguredSecurityReview() {
    const built = implemented(
      start({
        securityReview: true,
      }),
    );

    const reviewed = provide(built, testing(original), review("code"));

    const securityRequest = engineeringRoute(reviewed);

    expectStage(securityRequest, {
      stage: "review",
      role: "security",
    });

    const wrongRole = appendStage(reviewed, securityRequest, review("code"));

    /** Route a second code review in place of the required security review. */
    function routeSecondCodeReview() {
      return engineeringRoute(wrongRole);
    }

    expectRouteError(Result.try(routeSecondCodeReview), "Unexpected engineering stage");

    const rejected = appendStage(reviewed, securityRequest, {
      ...review("security"),
      decision: "reject",
    });

    expectBlock(engineeringRoute(rejected satisfies EngineeringSnapshot), "Review");

    const findings = [
      {
        description: "Access bypass",
        evidence: "trace:5",
        blocking: true,
      },
    ];

    const blocked = appendStage(reviewed, securityRequest, {
      ...review("security"),
      findings,
    }) satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(blocked), "Review");
  },
);

it(
  "recheck the candidate and every protected report on recovery",
  /** Recovery rechecks the candidate, test evidence, and both reviewers' reports before acceptance. */
  function revalidateRecoveredWorkflow() {
    const built = implemented(
      start({
        securityReview: true,
      }),
    );

    const completed = provide(built, testing(original), review("code"), review("security"));

    const changed = {
      ...completed,
      current: repaired,
    } satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(changed), "Candidate");

    const missingReports = {
      ...completed,
      verified: [],
    } satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(missingReports), "Evidence");

    for (const ownerId of ["code-reviewer", "security-reviewer"]) {
      /** Keep the reference if its owner differs from the selected reviewer. */
      function hasDifferentReportOwner(ref: NonNullable<typeof completed.verified>[number]) {
        return ref.ownerId !== ownerId;
      }

      /** Collect verified report references from all owners except the selected reviewer. */
      function excludeReviewerReports() {
        return completed.verified.filter(hasDifferentReportOwner);
      }

      const verified = excludeReviewerReports();

      const missingReview = {
        ...completed,
        verified,
      } satisfies EngineeringSnapshot;

      expectBlock(engineeringRoute(missingReview), "Review");
    }
  },
);

it.each([
  [
    "owner",
    {
      ownerId: "another-reviewer",
    },
  ],
  [
    "digest",
    {
      digest: "0".repeat(64),
    },
  ],
])(
  "block acceptance when only the security report %s changes",
  /** Changing only the security report's owner or digest blocks acceptance. */
  function blockAlteredSecurityReports(_, change) {
    const built = implemented(
      start({
        securityReview: true,
      }),
    );

    const security = review("security");

    const completed = provide(built, testing(original), review("code"), security);

    expectUnalteredReportAcceptance(engineeringRoute(completed).status, "accepted");

    /** Apply this case's single owner or digest change to the supplied reference. */
    function alteredReference(ref: (typeof completed.verified)[number]) {
      return {
        ...ref,
        ...change,
      };
    }

    /** Replace the owner or digest only if the security reviewer owns this reference. */
    function applySecurityReportChange(ref: NonNullable<typeof completed.verified>[number]) {
      return ref.ownerId === security.ownerId ? alteredReference(ref) : ref;
    }

    /** Change the security reviewer's verified references while preserving every other reference. */
    function alterSecurityReportReferences() {
      return completed.verified.map(applySecurityReportChange);
    }

    const verified = alterSecurityReportReferences();

    const altered = {
      ...completed,
      verified,
    } satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(altered), "Review");
  },
);

/** The workflow accepts the candidate before the security report changes. */
function expectUnalteredReportAcceptance(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.each([
  [
    "model claim",
    {
      source: "model",
    },
  ],
  [
    "cached result",
    {
      source: "cache",
    },
  ],
  [
    "unplanned command",
    {
      command: ["true"],
    },
  ],
  [
    "unknown criterion",
    {
      criterion: "unplanned",
    },
  ],
  [
    "unplanned tool",
    {
      tool: "another-runner",
    },
  ],
  [
    "unplanned trial",
    {
      trial: "retry",
    },
  ],
  [
    "other candidate",
    {
      candidate: repaired,
    },
  ],
  [
    "unavailable report",
    {
      report: null,
    },
  ],
  [
    "different owner",
    {
      report: {
        ownerId: "other",
        digest: "a".repeat(64),
      },
    },
  ],
  [
    "skipped check",
    {
      check: "skipped",
    },
  ],
  [
    "failed tool",
    {
      operation: "failed",
    },
  ],
  [
    "missing read",
    {
      failures: [
        {
          path: ["read"],
          required: true,
          code: "Unavailable",
        },
      ],
    },
  ],
])(
  "block invalid evidence (%s) instead of accepting or scheduling rework",
  /** Invalid test evidence blocks the workflow instead of triggering acceptance or rework. */
  function blockInvalidTestEvidence(_, override) {
    const outcomes = testing(original);

    /** Copy the test record with the supplied values replacing matching fields. */
    function overrideTestEvidence(entry: NonNullable<typeof outcomes.records>[number]) {
      return {
        ...entry,
        ...override,
      };
    }

    /** Introduce the same evidence defect into every test record. */
    function invalidateTestRecords() {
      return outcomes.records.map(overrideTestEvidence);
    }

    const records = invalidateTestRecords();

    const invalid = provide(implemented(), {
      ...outcomes,
      records,
    }) satisfies EngineeringSnapshot;

    expectBlock(engineeringRoute(invalid), "Evidence");
  },
);

it(
  "do not accept an empty or partial set of passing observations",
  /** The workflow blocks acceptance when passing observations omit any required criterion. */
  function rejectIncompletePassingEvidence() {
    const outcomes = testing(original);

    for (const records of [[], outcomes.records.slice(1)]) {
      const incomplete = provide(implemented(), {
        ...outcomes,
        records,
      }) satisfies EngineeringSnapshot;

      expectBlock(engineeringRoute(incomplete), "Evidence");
    }
  },
);
