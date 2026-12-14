import { isDeepStrictEqual } from "node:util";
import {
  type CaseProfile,
  type CaseRun,
  type CaseSnapshot,
  fingerprint,
  type Judgment,
  judgmentReference,
} from "./rubric.ts";

type Request = ReturnType<typeof request>;
type Vote = ReturnType<typeof votes>[number];

function request(plan: CaseProfile, run: CaseRun, reviewer: string) {
  const criteria = plan.rubric.quality.map(({ id, pass, fail }) => ({ id, pass, fail }));
  const token = fingerprint([run.capture, run.records, reviewer]);

  // Even an artifact owner can reveal which stack produced the answer.
  return { reviewer, token, question: plan.fixture.question, criteria };
}

function checkRatings({ ratings }: Judgment, target: Request) {
  const ids = new Set(ratings.map(({ criterion }) => criterion));
  if (ids.size !== ratings.length) throw Error("Duplicate rating");

  for (const id of ids) {
    if (!target.criteria.some((axis) => axis.id === id)) throw Error("Unexpected rating");
  }
}

function votes(requests: readonly Request[], run: CaseRun, verified: CaseSnapshot["verified"]) {
  const seen = new Set<string>();

  return run.judgments.flatMap((judgment) => {
    const { reviewer, ratings } = judgment;
    const target = requests.find((entry) => entry.reviewer === reviewer);
    if (!target || seen.has(reviewer)) throw Error("Unexpected reviewer");

    seen.add(reviewer);
    checkRatings(judgment, target);

    const report = judgmentReference(judgment);
    if (
      judgment.request !== target.token ||
      !verified.some((ref) => isDeepStrictEqual(ref, report))
    )
      return [];

    return [{ report, ratings }];
  });
}

function criterion(id: string, ballots: readonly Vote[], required: number) {
  const votes = ballots.flatMap(({ report, ratings }) => {
    const rating = ratings.find((entry) => entry.criterion === id);

    return rating ? [{ report, grade: rating.grade }] : [];
  });

  const grades = new Set(votes.map(({ grade }) => grade));
  const unanimous = votes.length === required && grades.size === 1;
  const status = unanimous ? (votes[0]?.grade ?? "inconclusive") : "inconclusive";

  return { criterion: id, status, votes, disputed: grades.size > 1 };
}

function pending(targets: readonly Request[], ballots: readonly Vote[]) {
  return targets.filter(({ reviewer, criteria }) => {
    const vote = ballots.find(({ report }) => report.ownerId === reviewer);

    return vote?.ratings.length !== criteria.length;
  });
}

/** Issue blind requests only for the run admitted by the deterministic gate. */
export function judgments(snapshot: CaseSnapshot, eligible: CaseRun | undefined) {
  const { profile, verified } = snapshot;
  const targets = eligible ? profile.judges.map((judge) => request(profile, eligible, judge)) : [];
  const ballots = eligible ? votes(targets, eligible, verified) : [];

  const quality = profile.rubric.quality.map(({ id }) =>
    criterion(id, ballots, profile.judges.length),
  );
  const disagreement = quality.filter(({ disputed }) => disputed).map(({ criterion }) => criterion);

  return { quality, disagreement, requests: pending(targets, ballots) };
}
