import { Result, Schema as S } from "effect";

const at = S.Int.check(S.isGreaterThanOrEqualTo(0));
const text = S.String.check(S.isPattern(/\S/u));
const claim = S.Struct({
  at,
  kind: S.Literals(["requirement", "constraint", "exclusion", "example", "dependency"]),
  topic: S.String.check(S.isPattern(/^[a-z][a-z0-9._-]{0,79}$/u)),
  value: text,
});
const question = S.Struct({ at, kind: S.Literal("question"), question: text });
const reading = S.Union([claim, question, S.Struct({ at, kind: S.Literal("context") })]);
const review = S.Struct({ version: S.String, entries: S.Array(reading) });
const decode = S.decodeUnknownResult(review, { onExcessProperty: "error" });

/** Trusted interpretation of one verbatim statement. Topics are single-valued decision slots. */
export type Reading = typeof reading.Type;

/** A reviewer must bind every selection to the exact version and statement index. */
export type BriefReview = typeof review.Type;

type Statement = {
  url: string;
  hash: string;
  part: "summary" | "description" | "field" | "comment" | "link" | "parent";
  field?: string;
  line: number;
  quote: string;
};
type Claim = typeof claim.Type;

function citations(topic: string, claims: Claim[]) {
  return { topic, citations: [...new Set(claims.map(({ at }) => at))] };
}

function conflicting(claims: Claim[]) {
  const values = new Set(claims.map(({ value }) => value));
  const excluded = claims.some(({ kind }) => kind === "exclusion");

  return values.size > 1 || (excluded && claims.some(({ kind }) => kind !== "exclusion"));
}

function conflicts(entries: readonly Reading[]) {
  const claims = entries.filter((entry) => "topic" in entry);
  const topics = Map.groupBy(claims, (entry) => entry.topic);

  return [...topics].flatMap(([topic, group]) =>
    conflicting(group) ? [citations(topic, group)] : [],
  );
}

function classify(statements: Statement[], entries: readonly Reading[]) {
  const covered = new Set(entries.map(({ at }) => at));
  const unreviewed = statements.flatMap((_, index) => (covered.has(index) ? [] : [index]));
  const questions = entries.filter((entry) => entry.kind === "question");
  const disputed = conflicts(entries);
  const requirements = entries.filter((entry) => entry.kind === "requirement");

  const ready =
    requirements.length > 0 && !unreviewed.length && !questions.length && !disputed.length;

  return {
    ready,
    statements,
    requirements,
    constraints: entries.filter((entry) => entry.kind === "constraint"),
    exclusions: entries.filter((entry) => entry.kind === "exclusion"),
    examples: entries.filter((entry) => entry.kind === "example"),
    dependencies: entries.filter((entry) => entry.kind === "dependency"),
    questions,
    conflicts: disputed,
    unreviewed,
  };
}

/** Pin a trusted review before doing I/O so later edits cannot change the pending decision. */
export function pinReview(accepted?: BriefReview) {
  if (accepted === undefined) return Result.succeed(undefined);

  const decoded = decode(accepted);
  if (Result.isFailure(decoded) || decoded.success.entries.length > 4096)
    return Result.fail("InvalidReview" as const);

  return Result.succeed(decoded.success);
}

/** A draft cannot authorize a decision. A new review never replaces or edits source quotes. */
export function taskBrief(statements: Statement[], version: string, review?: BriefReview) {
  if (!review) return Result.succeed(classify(statements, []));
  if (version !== review.version) return Result.fail("StaleReview" as const);
  if (review.entries.some(({ at }) => at >= statements.length))
    return Result.fail("InvalidReview" as const);

  return Result.succeed(classify(statements, review.entries));
}
