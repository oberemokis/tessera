import { isDeepStrictEqual } from "node:util";
import {
  type CaseProfile,
  type CaseRun,
  type CaseSnapshot,
  fingerprint,
  type Judgment,
  judgmentReference,
} from "./rubric.ts";

/** A blind review request supplies the reviewer, token, question, and quality criteria. */
type Request = ReturnType<typeof request>;

/** An accepted ballot pairs a verified report identity with the reviewer's ratings. */
type Vote = ReturnType<typeof votes>[number];

/** Build a blind request with the question, criteria, and a run-specific reviewer token. */
function request(plan: CaseProfile, run: CaseRun, reviewer: string) {
  /** Keep only this criterion's identifier and its pass and fail rules. */
  function extractCriterionGuidance({
    id,
    pass,
    fail,
  }: NonNullable<typeof plan.rubric.quality>[number]) {
    return {
      id,
      pass,
      fail,
    };
  }

  /** Collect quality criterion identifiers and pass and fail rules for reviewers. */
  function prepareReviewCriteria() {
    return plan.rubric.quality.map(extractCriterionGuidance);
  }

  const criteria = prepareReviewCriteria();

  const token = fingerprint([run.capture, run.records, reviewer]);

  // Even an artifact owner can reveal which stack produced the answer.
  return {
    reviewer,
    token,
    question: plan.fixture.question,
    criteria,
  };
}

/** Reject duplicate or unrequested criterion ratings while allowing missing ratings. */
function checkRatings({ ratings }: Judgment, target: Request) {
  /** Extract the criterion identifier from this rating. */
  function ratedCriterionId({ criterion }: NonNullable<typeof ratings>[number]) {
    return criterion;
  }

  /** Retain repeated criterion identifiers for validation. */
  function ratedCriteria() {
    return ratings.map(ratedCriterionId);
  }

  const ids = new Set(ratedCriteria());
  if (ids.size !== ratings.length) {
    throw Error("Duplicate rating");
  }

  for (const id of ids) {
    /** Determine whether this requested criterion matches the rating's criterion identifier. */
    function matchesRatedCriterion(axis: NonNullable<typeof target.criteria>[number]) {
      return axis.id === id;
    }

    /** Check whether the judgment covers a criterion declared by the target. */
    function isTargetCriterion() {
      return target.criteria.some(matchesRatedCriterion);
    }

    if (!isTargetCriterion()) {
      throw Error("Unexpected rating");
    }
  }
}

/** Collect verified ballots with matching tokens; reject unknown or repeated reviewers and invalid ratings. */
function votes(requests: readonly Request[], run: CaseRun, verified: CaseSnapshot["verified"]) {
  const seen = new Set<string>();

  /** Validate the reviewer and ratings, then omit judgments with mismatched tokens or unverified reports. */
  function admitJudgmentBallot(judgment: NonNullable<typeof run.judgments>[number]) {
    const { reviewer, ratings } = judgment;

    /** Determine whether this request and judgment name the same reviewer. */
    function matchesJudgmentReviewer(entry: NonNullable<typeof requests>[number]) {
      return entry.reviewer === reviewer;
    }

    /** Find the first request addressed to the judgment's reviewer. */
    function findReviewerRequest() {
      return requests.find(matchesJudgmentReviewer);
    }

    const target = findReviewerRequest();

    if (!target) {
      throw Error("Unexpected reviewer");
    }

    if (seen.has(reviewer)) {
      throw Error("Unexpected reviewer");
    }

    seen.add(reviewer);

    checkRatings(judgment, target);

    const report = judgmentReference(judgment);

    /** Compare this verified artifact with the judgment report by owner and digest. */
    function matchesJudgmentReport(ref: NonNullable<typeof verified>[number]) {
      return isDeepStrictEqual(ref, report);
    }

    /** Check for a verified report matching this judgment. */
    function hasVerifiedReport() {
      return verified.some(matchesJudgmentReport);
    }

    /** The judgment's token differs from the request token or no verified report matches. */
    const hasTokenOrReportMismatch = () =>
      judgment.request !== target.token || !hasVerifiedReport();

    if (hasTokenOrReportMismatch()) {
      return [];
    }

    return [
      {
        report,
        ratings,
      },
    ];
  }

  return run.judgments.flatMap(admitJudgmentBallot);
}

/** Return inconclusive unless all required reviewers agree, and flag conflicting grades. */
function criterion(id: string, ballots: readonly Vote[], required: number) {
  /** Return this ballot's report and grade only if it rates the criterion. */
  function extractCriterionVote({ report, ratings }: NonNullable<typeof ballots>[number]) {
    /** Determine whether this rating names the criterion under review. */
    function matchesCriterionId(entry: NonNullable<typeof ratings>[number]) {
      return entry.criterion === id;
    }

    /** Find the ballot's first rating for the requested criterion. */
    function findCriterionRating() {
      return ratings.find(matchesCriterionId);
    }

    const rating = findCriterionRating();

    return rating
      ? [
          {
            report,
            grade: rating.grade,
          },
        ]
      : [];
  }

  /** Gather grades and report references from ballots that rate this criterion. */
  function collectCriterionVotes() {
    return ballots.flatMap(extractCriterionVote);
  }

  const votes = collectCriterionVotes();

  /** Extract this vote's grade to compare reviewers' judgments. */
  function extractVoteGrade({ grade }: NonNullable<typeof votes>[number]) {
    return grade;
  }

  /** Collect grades in vote order. */
  function voteGrades() {
    return votes.map(extractVoteGrade);
  }

  const grades = new Set(voteGrades());

  /** A unanimous subset still cannot decide a criterion without the required vote count. */
  function hasUnanimousQuorum() {
    return votes.length === required && grades.size === 1;
  }

  const status = hasUnanimousQuorum() ? (votes[0]?.grade ?? "inconclusive") : "inconclusive";

  return {
    criterion: id,
    status,
    votes,
    disputed: grades.size > 1,
  };
}

/** Keep requests with missing ballots or mismatched rating and criterion counts. */
function pending(targets: readonly Request[], ballots: readonly Vote[]) {
  /** Keep this request if no ballot matches or rating and criterion counts differ. */
  function lacksCompleteBallot({ reviewer, criteria }: NonNullable<typeof targets>[number]) {
    /** Determine whether the reviewer owns this ballot's report. */
    function reviewerOwnsReport({ report }: NonNullable<typeof ballots>[number]) {
      return report.ownerId === reviewer;
    }

    /** Find the first ballot whose report owner matches this reviewer. */
    function findReviewerBallot() {
      return ballots.find(reviewerOwnsReport);
    }

    const vote = findReviewerBallot();

    return vote?.ratings.length !== criteria.length;
  }

  return targets.filter(lacksCompleteBallot);
}

/** Issue blind requests only for the run admitted by the deterministic gate. */
export function judgments(
  snapshot: CaseSnapshot,
  eligible:
    /** Supply the admitted run to prepare blind requests and assess its judgments. */
    | CaseRun
    /** Without an eligible run, the evaluator returns no requests and only inconclusive grades. */
    | undefined,
) {
  const { profile, verified } = snapshot;

  /** Issue one request per judge for the same eligible run. */
  function requestsFor(run: CaseRun) {
    /** Prepare a blind request for this judge and the eligible run. */
    function buildJudgeRequest(judge: string) {
      return request(profile, run, judge);
    }

    return profile.judges.map(buildJudgeRequest);
  }

  const targets = eligible ? requestsFor(eligible) : [];

  const ballots = eligible ? votes(targets, eligible, verified) : [];

  /** Require all configured judges to agree when grading this criterion. */
  function assessQualityCriterion({ id }: NonNullable<typeof profile.rubric.quality>[number]) {
    return criterion(id, ballots, profile.judges.length);
  }

  /** Evaluate every quality criterion in rubric order using the full judge count. */
  function assessQualityCriteria() {
    return profile.rubric.quality.map(assessQualityCriterion);
  }

  const quality = assessQualityCriteria();

  /** Keep this criterion when its votes contain different grades. */
  function hasDisputedGrades({ disputed }: NonNullable<typeof quality>[number]) {
    return disputed;
  }

  /** Extract the identifier of this disputed quality criterion. */
  function disputedCriterionId({ criterion }: (typeof quality)[number]) {
    return criterion;
  }

  /** List identifiers of quality criteria with conflicting grades in rubric order. */
  function listDisputedCriteria() {
    return quality.filter(hasDisputedGrades).map(disputedCriterionId);
  }

  const disagreement = listDisputedCriteria();

  return {
    quality,
    disagreement,
    requests: pending(targets, ballots),
  };
}
