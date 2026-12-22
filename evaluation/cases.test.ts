import { Result } from "effect";
import { expect, it } from "vitest";
import { evaluateCases } from "./cases.ts";
import { judge, profile, sample, snapshot } from "./case-fixture.ts";
import { type CaseRun, type CaseSnapshot, checkTarget } from "./rubric.ts";

/** Observe the reports attached to an explanation vote. */
type VoteReportOwners =
  /** Reviewers in the order of the recorded reports. */
  | readonly string[]
  /** The vote is missing. */
  | undefined;

/** Compare independently assigned blind review requests. */
type ReviewerToken =
  /** Token issued to the other reviewer. */
  | string
  /** The other reviewer received no request. */
  | undefined;

/** Return the first candidate trial from the evaluated snapshot or throw if absent. */
function row(input: CaseSnapshot) {
  const result = evaluateCases(input);

  /** Match only the candidate's first trial. */
  function isFirstCandidateTrial({ side, trial }: NonNullable<typeof result.rows>[number]) {
    return side === "candidate" && trial === "first";
  }

  /** Find the candidate's first trial in the evaluation report. */
  function findFirstCandidateTrial() {
    return result.rows.find(isFirstCandidateTrial);
  }

  const first = findFirstCandidateTrial();
  if (!first) {
    throw Error("Missing first candidate trial");
  }

  return first;
}

/** Evaluate one run and return the first candidate trial or throw if absent. */
function assess(run: CaseRun) {
  return row(snapshot(run));
}

it(
  "request separate blind judgments only after the required checks pass",
  /** Request separate blind reviews only after the required citation check passes. */
  function requestBlindReviews() {
    const result = assess(sample());

    expectPendingBlindReview(result, "inconclusive", [
      {
        criterion: "citation",
        status: "passed",
      },
    ]);

    /** Return the reviewer named in each request. */
    function requestedReviewer({ reviewer }: NonNullable<typeof result.requests>[number]) {
      return reviewer;
    }

    /** Preserve reviewer assignment order. */
    function requestedReviewers() {
      return result.requests.map(requestedReviewer);
    }

    expectBothReviewers(requestedReviewers(), ["ada", "ben"]);

    const [ada, ben] = result.requests;

    expectReviewerIsolation(ada, ben?.token, [
      {
        id: "explanation",
        pass: "Explains the major constraint",
        fail: "Names a skill without a reason",
      },
    ]);

    for (const request of result.requests) {
      expectBlindReviewRequests(
        JSON.stringify(request),
        /candidate|baseline|writer|model-|cost|improvement|ownerId/u,
      );
    }

    /** Pending reviews must not mask completed citation checks. */
    function expectPendingBlindReview(
      observed: typeof result,
      expectedStatus: string,
      expectedChecks: object,
    ) {
      expect(observed.status).toBe(expectedStatus);
      expect(observed.checks).toMatchObject(expectedChecks);
    }

    /** Reviewers receive distinct tokens and the assigned rubric. */
    function expectReviewerIsolation(
      observed: typeof ada,
      expectedOtherToken: ReviewerToken,
      expectedCriteria: unknown,
    ) {
      expect(observed?.token).not.toBe(expectedOtherToken);
      expect(observed?.criteria).toEqual(expectedCriteria);
    }
  },
);

/** Review requests list Ada first and Ben second. */
function expectBothReviewers(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Each request hides the side, writer, model, cost, improvements, and owner ID. */
function expectBlindReviewRequests(observed: string, expected: RegExp) {
  expect(observed).not.toMatch(expected);
}

it(
  "score the baseline and the candidate independently and retain the costs and sources",
  /** Score baseline and candidate independently while retaining each side's cost and model. */
  function scoreSidesIndependently() {
    const baseline = judge(sample("good", "first", "baseline"));

    const candidate = judge(sample());

    const input = snapshot(baseline, candidate);

    const report = evaluateCases(input);

    /** Match rows from the first trial on either side. */
    function isFirstTrial({ trial }: NonNullable<typeof report.rows>[number]) {
      return trial === "first";
    }

    /** Collect all report rows for the first trial. */
    function collectFirstTrialRows() {
      return report.rows.filter(isFirstTrial);
    }

    const first = collectFirstTrialRows();

    /** Pair each evaluation side with its trial status. */
    function sideAndStatus({ side, status }: NonNullable<typeof first>[number]) {
      return [side, status];
    }

    /** Pair the first trial's sides with their statuses. */
    function trialStatuses() {
      return first.map(sideAndStatus);
    }

    expectBothFirstTrialsPass(trialStatuses(), [
      ["baseline", "passed"],
      ["candidate", "passed"],
    ]);

    /** Return the trial's recorded cost in micros. */
    function trialCostMicros({ costMicros }: NonNullable<typeof first>[number]) {
      return costMicros;
    }

    /** Compare recorded costs without converting from micros. */
    function trialCosts() {
      return first.map(trialCostMicros);
    }

    expectFirstTrialCosts(trialCosts(), [7, 5]);

    /** Return the selected model or undefined when the selection is absent. */
    function selectedModel({ selection }: NonNullable<typeof first>[number]) {
      return selection?.model;
    }

    /** Report model selections in trial order. */
    function trialModels() {
      return first.map(selectedModel);
    }

    expectSelectedModels(trialModels(), ["model-a", "model-b"]);

    expectCaseRow(row(input), {
      selection: {
        tools: ["selectSkills"],
        skills: ["project:skill/current"],
      },
      selectionMatched: true,
      failure: null,
      disagreement: [],
      requests: [],
      quality: [
        {
          criterion: "explanation",
          status: "passed",
        },
      ],
    });

    /** Return the owner ID from the vote's report. */
    function voteReportOwner({
      report,
    }: ReturnType<typeof row>["quality"][number]["votes"][number]) {
      return report.ownerId;
    }

    /** Return the report owners of the first quality sample, if present. */
    function voteOwners() {
      return row(input).quality[0]?.votes.map(voteReportOwner);
    }

    expectVoteReportOwners(voteOwners(), ["ada", "ben"]);

    /** Match rows from the second trial on either side. */
    function isSecondTrial({ trial }: NonNullable<typeof report.rows>[number]) {
      return trial === "second";
    }

    /** Return the evaluation status for a second-trial row. */
    function secondTrialStatus({ status }: (typeof report.rows)[number]) {
      return status;
    }

    /** Compare the outcomes recorded for the second trial. */
    function secondTrialStatuses() {
      return report.rows.filter(isSecondTrial).map(secondTrialStatus);
    }

    expectInconclusiveSecondTrials(secondTrialStatuses(), ["inconclusive", "inconclusive"]);

    expectSameReportAfterSerialization(evaluateCases(JSON.parse(JSON.stringify(input))), report);
  },
);

/** The first trial lists the passing baseline before the passing candidate. */
function expectBothFirstTrialsPass(observed: string[][], expected: string[][]) {
  expect(observed).toEqual(expected);
}

/** The baseline costs 7 micros and the candidate costs 5 micros. */
function expectFirstTrialCosts(observed: unknown, expected: readonly number[]) {
  expect(observed).toEqual(expected);
}

/** The baseline selects model-a and the candidate selects model-b. */
function expectSelectedModels(observed: unknown, expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/**
 * Match the selection and verdict recorded for one evaluated case.
 * @param observed - Evaluation row.
 * @param expected - Required row fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectCaseRow(observed: ReturnType<typeof row>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Ada and Ben own the explanation vote reports, in that order. */
function expectVoteReportOwners(observed: VoteReportOwners, expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Both sides remain inconclusive on the second trial. */
function expectInconclusiveSecondTrials(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** The snapshot produces the same report after a JSON round trip. */
function expectSameReportAfterSerialization(
  observed: ReturnType<typeof evaluateCases>,
  expected: unknown,
) {
  expect(observed).toEqual(expected);
}

it(
  "fail a completed but defective answer before any opinion can excuse it",
  /** Fail a completed answer with a bad citation despite favorable reviews. */
  function failDefectiveAnswer() {
    const defective = sample("defective");

    const favorable = judge(sample()).judgments;

    const result = assess({
      ...defective,
      judgments: favorable,
    });

    expectCitationFailureOverridesVotes(result, {
      status: "failed",
      requests: [],
      failure: null,
      selectionMatched: true,
      checks: [
        {
          criterion: "citation",
          status: "failed",
        },
      ],
      quality: [
        {
          status: "inconclusive",
          votes: [],
        },
      ],
    });
  },
);

/** The citation failure overrides favorable judgments, leaving no votes or review requests. */
function expectCitationFailureOverridesVotes(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "separate an unavailable operation from a failed assertion and a missing report",
  /** Distinguish timeouts and missing reports from failed citation checks. */
  function distinguishMissingEvidence() {
    expectAssessment(assess(sample("unavailable")), {
      status: "inconclusive",
      failure: "Timeout",
      costMicros: 5,
      requests: [],
    });

    const missing = assess(sample("insufficient"));

    expectMissingReportInconclusive(missing, {
      status: "inconclusive",
      failure: null,
      requests: [],
      checks: [
        {
          status: "inconclusive",
        },
      ],
    });
  },
);

/**
 * Check the assessment returned for a case run.
 * @param observed - Case assessment.
 * @param expected - Required verdict or review fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectAssessment(observed: ReturnType<typeof assess>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** A missing report leaves the check inconclusive without operational failure or review requests. */
function expectMissingReportInconclusive(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Return a run with updated selection and a recalculated candidate for every record. */
function changedSelection(run: CaseRun, change: Partial<CaseRun["capture"]["selection"]>) {
  const selection = {
    ...run.capture.selection,
    ...change,
  };

  const capture = {
    ...run.capture,
    selection,
  };

  const candidate = checkTarget(profile, capture);

  /** Copy the observation record, replacing only its candidate. */
  function recordWithRevisedCandidate(record: NonNullable<typeof run.records>[number]) {
    return {
      ...record,
      candidate,
    };
  }

  /** Align all observation records with the candidate derived from the revised capture. */
  function alignRecordCandidates() {
    return run.records.map(recordWithRevisedCandidate);
  }

  const records = alignRecordCandidates();

  return {
    ...run,
    capture,
    records,
  };
}

it(
  "record model, tool and skill selection errors even when the answer passes the check",
  /** Fail incorrect model, tool, or skill selections despite a passing answer check. */
  function rejectSelectionMismatches() {
    const run = sample();

    for (const change of [
      {
        model: "other",
      },
      {
        tools: [],
      },
      {
        skills: ["project:skill/legacy"],
      },
    ]) {
      expectAssessment(assess(changedSelection(run, change)), {
        status: "failed",
        selectionMatched: false,
        checks: [
          {
            status: "passed",
          },
        ],
        requests: [],
      });
    }
  },
);

/** Build a completed run for the specified trial without output or observation records. */
function missingAnswer(trial: string): CaseRun {
  const run = sample("good", trial);

  const result = {
    _tag: "completed",
    output: null,
  } as const;

  return {
    ...run,
    capture: {
      ...run.capture,
      result,
    },
    records: [],
  };
}

it(
  "keep a verified selection failure across timeouts and absent answers",
  /** Preserve verified selection failures despite timeouts or missing answers. */
  function retainSelectionFailures() {
    const timeout = sample("unavailable");

    const missing = missingAnswer("second");

    const wrong = {
      model: "other",
    };

    const input = snapshot(changedSelection(timeout, wrong), changedSelection(missing, wrong));

    const { rows, proposals } = evaluateCases(input);

    const failed = {
      status: "failed",
      selectionMatched: false,
      checks: [],
      requests: [],
    };

    /** Match only rows for the candidate side. */
    function isCandidateSide({ side }: NonNullable<typeof rows>[number]) {
      return side === "candidate";
    }

    /** Restrict the observations to candidate trials. */
    function candidateRows() {
      return rows.filter(isCandidateSide);
    }

    expectBothSelectionFailures(candidateRows(), [
      {
        ...failed,
        reason: "OperationFailed",
        failure: "Timeout",
      },
      {
        ...failed,
        reason: "MissingEvidence",
        failure: null,
      },
    ]);

    expectSelectionProposal(proposals, [
      {
        side: "candidate",
        criterion: "selection",
        trials: ["first", "second"],
      },
    ]);
  },
);

/** Both trials fail selection without checks or requests, distinguishing timeout from missing evidence. */
function expectBothSelectionFailures(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** One candidate selection proposal cites the first and second trials. */
function expectSelectionProposal(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "only attribute selection errors to fresh, comparable captures",
  /** Attribute selection errors only to fresh captures for the same target. */
  function requireComparableCaptures() {
    const correct = missingAnswer("first");

    const wrong = changedSelection(correct, {
      model: "other",
    });

    expectAssessment(assess(correct), {
      status: "inconclusive",
      selectionMatched: true,
    });

    for (const change of [
      {
        source: "cache",
      },
      {
        target: "0".repeat(64),
      },
    ] as const) {
      const capture = {
        ...wrong.capture,
        ...change,
      };

      expectAssessment(
        assess({
          ...wrong,
          capture,
        }),
        {
          status: "inconclusive",
          selectionMatched: null,
          reason: "Incomparable",
        },
      );
    }
  },
);

it(
  "never use stale checks, model claims or cached runs as fresh evidence",
  /** Exclude cached runs, model claims, stale checks, and failed operations from fresh evidence. */
  function excludeUnreliableEvidence() {
    const run = judge(sample());

    const capture = {
      ...run.capture,
      source: "cache",
    } as const;

    expectAssessment(
      assess({
        ...run,
        capture,
      }),
      {
        status: "inconclusive",
        requests: [],
      },
    );

    const [record] = run.records;
    if (!record) {
      throw Error("Missing observation");
    }

    const other = {
      ...record.candidate,
      revision: "other",
    };

    for (const change of [
      {
        source: "model",
      },
      {
        candidate: other,
      },
      {
        operation: "failed",
      },
    ] as const) {
      const result = assess({
        ...run,
        records: [
          {
            ...record,
            ...change,
          },
        ],
      });

      expectUntrustedChecksInconclusive(result, {
        status: "inconclusive",
        requests: [],
      });
    }
  },
);

/** Model claims, mismatched revisions, and failed operations each leave trials inconclusive without review requests. */
function expectUntrustedChecksInconclusive(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "invalidate a capture on fixture, rubric, baseline, candidate or input drift",
  /** Invalidate captures when the fixture, question, rubric, baseline, or candidate changes. */
  function invalidateOutdatedCaptures() {
    const input = snapshot(judge(sample()));

    for (const change of [
      {
        fixture: {
          ...profile.fixture,
          version: 3,
        },
      },
      {
        rubric: {
          ...profile.rubric,
          version: 4,
        },
      },
      {
        baseline: {
          ...profile.baseline,
          version: 5,
        },
      },
      {
        candidate: {
          ...profile.candidate,
          build: "3".repeat(64),
        },
      },
      {
        fixture: {
          ...profile.fixture,
          question: "Pick any skill.",
        },
      },
    ]) {
      expectCaseRow(
        row({
          ...input,
          profile: {
            ...profile,
            ...change,
          },
        }),
        {
          status: "inconclusive",
          requests: [],
        },
      );
    }
  },
);

it(
  "require fresh access to the fixture, answer, check report and both signed-off judgments",
  /** Require current ownership verification for the fixture, answer, check report, and both judgments. */
  function requireVerifiedEvidenceOwners() {
    const input = snapshot(judge(sample()));

    expectFiveVerifiedReferences(input.verified, 5);

    /** Preserve the verified digest while substituting a different owner. */
    function mismatchedOwner(entry: (typeof input.verified)[number]) {
      return {
        ...entry,
        ownerId: "other",
      };
    }

    for (const ref of input.verified) {
      /** Replace the owner only when the entry matches the selected reference. */
      function reassignSelectedReference(entry: NonNullable<typeof input.verified>[number]) {
        return entry === ref ? mismatchedOwner(entry) : entry;
      }

      /** Change one reference's owner while preserving all other verified references. */
      function changeVerifiedReferenceOwner() {
        return input.verified.map(reassignSelectedReference);
      }

      const verified = changeVerifiedReferenceOwner();

      expectJudgmentStatus(
        row({
          ...input,
          verified,
        }).status,
        "inconclusive",
      );
    }
  },
);

/** The snapshot contains exactly five verified evidence references. */
function expectFiveVerifiedReferences(observed: unknown, expected: number) {
  expect(observed).toHaveLength(expected);
}

/**
 * Check how a change to the evidence affects the judgment.
 * @param observed - Reported status.
 * @param expected - Required judgment status.
 * @returns Nothing; a mismatch fails the test.
 */
function expectJudgmentStatus(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "retain disagreement without turning a split vote into a quality failure",
  /** Record reviewer disagreement without treating a split vote as a quality failure. */
  function retainSplitVotes() {
    const first = judge(sample(), ["passed", "failed"]);

    const second = judge(sample("good", "second"), ["failed", "passed"]);

    const input = snapshot(first, second);

    expectCaseRow(row(input), {
      status: "inconclusive",
      disagreement: ["explanation"],
      failure: null,
      quality: [
        {
          status: "inconclusive",
          votes: [
            {
              grade: "passed",
            },
            {
              grade: "failed",
            },
          ],
        },
      ],
    });

    expectNoProposals(evaluateCases(input).proposals, []);
  },
);

/**
 * Ensure inconclusive evidence produces no proposed changes.
 * @param observed - Proposals from the evaluation.
 * @param expected - Empty proposal list.
 * @returns Nothing; a mismatch fails the test.
 */
function expectNoProposals(
  observed: ReturnType<typeof evaluateCases>["proposals"],
  expected: readonly [],
) {
  expect(observed).toEqual(expected);
}

it(
  "reject self-review, repeated reviewers and votes for an undeclared axis",
  /** Reject self-review, duplicate reviewers, and ratings for undeclared criteria. */
  function rejectInvalidReviews() {
    const run = judge(sample());

    const [first] = run.judgments;
    if (!first) {
      throw Error("Missing judgment");
    }

    const vote = first;

    const input = snapshot(run);

    const judges = ["writer", "ada"] as const;

    /** Evaluate the snapshot with the writer and Ada as reviewers. */
    function evaluateWriterAsReviewer() {
      return evaluateCases({
        ...input,
        profile: {
          ...profile,
          judges,
        },
      });
    }

    expectInvalidCase(Result.try(evaluateWriterAsReviewer), "Failure");

    /** Assess a run containing two copies of one reviewer's judgment. */
    function assessRepeatedVote() {
      return assess({
        ...run,
        judgments: [vote, vote],
      });
    }

    expectInvalidCase(Result.try(assessRepeatedVote), "Failure");

    const ratings = [
      {
        criterion: "polish",
        grade: "passed",
      },
    ] as const;

    /** Assess a run with one passing rating for the undeclared polish criterion. */
    function assessUndeclaredPolishRating() {
      return assess({
        ...run,
        judgments: [
          {
            ...vote,
            ratings,
          },
        ],
      });
    }

    expectInvalidCase(Result.try(assessUndeclaredPolishRating), "Failure");
  },
);

/**
 * Require a malformed case or judgment to fail evaluation.
 * @param observed - Result of evaluating the case.
 * @param expected - Failure tag.
 * @returns Nothing; a mismatch fails the test.
 */
function expectInvalidCase(observed: Result.Result<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

it(
  "do not transfer opinions to another trial or changed evidence",
  /** Keep judgments tied to their original trial, observations, and verified ratings. */
  function bindJudgmentsToEvidence() {
    const run = judge(sample());

    const other = judge(sample("good", "second"));

    expectJudgmentStatus(
      assess({
        ...run,
        judgments: other.judgments,
      }).status,
      "inconclusive",
    );

    /** Return a copy of the record with a replacement observation. */
    function recordWithReplacementObservation(record: NonNullable<typeof run.records>[number]) {
      return {
        ...record,
        observation: "replacement",
      };
    }

    /** Replace the observation in every record while preserving other details. */
    function replaceRecordedObservations() {
      return run.records.map(recordWithReplacementObservation);
    }

    const records = replaceRecordedObservations();

    expectJudgmentStatus(
      assess({
        ...run,
        records,
      }).status,
      "inconclusive",
    );

    const input = snapshot(run);

    const ratings = [
      {
        criterion: "explanation",
        grade: "failed",
      },
    ] as const;

    /** Copy one judgment and replace its ratings with a failing explanation grade. */
    function judgmentWithFailedExplanation(vote: NonNullable<typeof run.judgments>[number]) {
      return {
        ...vote,
        ratings,
      };
    }

    /** Give every judgment a failing explanation rating. */
    function replaceJudgmentRatings() {
      return run.judgments.map(judgmentWithFailedExplanation);
    }

    const judgments = replaceJudgmentRatings();

    expectJudgmentStatus(
      row({
        ...input,
        runs: [
          {
            ...run,
            judgments,
          },
        ],
      }).status,
      "inconclusive",
    );
  },
);

it(
  "a missing opinion cannot be replaced by a single confident reviewer",
  /** Keep the trial inconclusive when only one reviewer submits a judgment. */
  function requireTwoReviewers() {
    const run = judge(sample());

    expectAssessment(
      assess({
        ...run,
        judgments: run.judgments.slice(0, 1),
      }),
      {
        status: "inconclusive",
        disagreement: [],
        requests: [
          {
            reviewer: "ben",
          },
        ],
      },
    );
  },
);

it(
  "request a complete ballot when an authenticated reviewer omits a criterion",
  /** Request a complete ballot when a verified reviewer omits a criterion. */
  function requestCompleteBallot() {
    const run = judge(sample());

    /** Drop all ratings without changing the authenticated reviewer. */
    function emptyBallot(vote: (typeof run.judgments)[number]) {
      return {
        ...vote,
        ratings: [],
      };
    }

    /** Return Ben's judgment without ratings and leave other judgments unchanged. */
    function omitBenRatings(vote: NonNullable<typeof run.judgments>[number]) {
      return vote.reviewer === "ben" ? emptyBallot(vote) : vote;
    }

    /** Remove Ben's ratings while preserving all other reviewers' judgments. */
    function clearBenRatings() {
      return run.judgments.map(omitBenRatings);
    }

    const judgments = clearBenRatings();

    expectAssessment(
      assess({
        ...run,
        judgments,
      }),
      {
        status: "inconclusive",
        quality: [
          {
            votes: [
              {
                report: {
                  ownerId: "ada",
                },
              },
            ],
          },
        ],
        requests: [
          {
            reviewer: "ben",
          },
        ],
      },
    );
  },
);

it(
  "keep a unanimous mandatory failure even when another axis passes",
  /** Fail the trial when both reviewers reject the explanation despite a passing check. */
  function enforceMandatoryQualityFailure() {
    const run = judge(sample(), ["failed", "failed"]);

    expectAssessment(assess(run), {
      status: "failed",
      checks: [
        {
          status: "passed",
        },
      ],
      quality: [
        {
          criterion: "explanation",
          status: "failed",
        },
      ],
      disagreement: [],
    });
  },
);

it(
  "propose one reviewable improvement for two confirmed defects without editing the plan",
  /** Propose one improvement for two citation failures without changing the evaluation plan. */
  function proposeRepeatedCitationFix() {
    const first = sample("defective");

    const second = sample("defective", "second");

    const input = snapshot(second, first);

    const before = structuredClone(input);

    expectNoProposals(evaluateCases(snapshot(first)).proposals, []);

    expectQualifiedIdProposal(evaluateCases(input).proposals, [
      {
        status: "proposed",
        kind: "check",
        side: "candidate",
        criterion: "citation",
        trials: ["first", "second"],
        change: "Verify the qualified ID before submitting the answer.",
      },
    ]);

    expectUnchangedSnapshot(input, before);
  },
);

/** Both candidate citation failures prompt one proposal to verify the qualified ID before submission. */
function expectQualifiedIdProposal(
  observed: ReturnType<typeof evaluateCases>["proposals"],
  expected: unknown,
) {
  expect(observed).toEqual(expected);
}

/** Evaluation leaves the original input snapshot unchanged. */
function expectUnchangedSnapshot(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it(
  "separate repeated quality failures from unrelated or unconfirmed findings",
  /** Propose a skill improvement only for repeated failures of the same candidate criterion. */
  function requireRepeatedQualityFailures() {
    const first = judge(sample(), ["failed", "failed"]);

    const second = judge(sample("good", "second"), ["failed", "failed"]);

    const baseline = judge(sample("good", "second", "baseline"), ["failed", "failed"]);

    for (const other of [
      baseline,
      sample("defective", "second"),
      sample("insufficient", "second"),
    ]) {
      expectNoProposals(evaluateCases(snapshot(first, other)).proposals, []);
    }

    expectExplanationSkillProposal(evaluateCases(snapshot(first, second)).proposals, [
      {
        status: "proposed",
        kind: "skill",
        criterion: "explanation",
        trials: ["first", "second"],
      },
    ]);
  },
);

/** Two candidate explanation failures prompt one skill improvement proposal covering both trials. */
function expectExplanationSkillProposal(
  observed: ReturnType<typeof evaluateCases>["proposals"],
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

it(
  "reject duplicate slots, reused observations and retries masquerading as repetitions",
  /** Reject duplicate trial slots, repeated capture identifiers, and observations shared across trials. */
  function rejectReusedTrialEvidence() {
    const first = sample("defective");

    const second = sample("defective", "second");

    const capture = {
      ...second.capture,
      id: first.capture.id,
    };

    /** Evaluate a snapshot containing the first candidate run twice. */
    function evaluateDuplicateTrial() {
      return evaluateCases(snapshot(first, first));
    }

    expectInvalidCase(Result.try(evaluateDuplicateTrial), "Failure");

    /** Evaluate two trials that share the first trial's capture ID. */
    function evaluateSharedCaptureId() {
      return evaluateCases(
        snapshot(first, {
          ...second,
          capture,
        }),
      );
    }

    expectInvalidCase(Result.try(evaluateSharedCaptureId), "Failure");

    /** Evaluate two trials that both use the first trial's observation records. */
    function evaluateSharedObservations() {
      return evaluateCases(
        snapshot(first, {
          ...second,
          records: first.records,
        }),
      );
    }

    expectInvalidCase(Result.try(evaluateSharedObservations), "Failure");
  },
);

it(
  "reject ambiguous rubrics, unversioned variants and injected decisions",
  /** Reject ambiguous review rules, invalid versions, identical variants, and preset verdicts. */
  function rejectInvalidEvaluationProfiles() {
    const input = snapshot(sample());

    for (const change of [
      {
        judges: ["ada", "ada"],
      },
      {
        judges: ["ada"],
      },
      {
        trials: ["first", "first"],
      },
      {
        baseline: profile.candidate,
      },
      {
        fixture: {
          ...profile.fixture,
          version: 0,
        },
      },
      {
        rubric: {
          ...profile.rubric,
          checks: [...profile.rubric.checks, ...profile.rubric.checks],
        },
      },
      {
        candidate: {
          ...profile.candidate,
          version: null,
        },
      },
      {
        verdict: "passed",
      },
    ]) {
      /** Evaluate the snapshot with one invalid profile change at a time. */
      function evaluateAlteredProfile() {
        return evaluateCases({
          ...input,
          profile: {
            ...profile,
            ...change,
          },
        });
      }

      expectInvalidCase(Result.try(evaluateAlteredProfile), "Failure");
    }
  },
);
