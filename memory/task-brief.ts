import { Result, Schema as S } from "effect";

/** Supply a nonnegative integer as the statement index. */
const at = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Provide text containing at least one non-whitespace character. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply a statement index, claim category, topic, and nonblank value. */
const claim = S.Struct({
  /** Identify the source statement by its zero-based index. */
  at,

  /** Classify the claim as a requirement, constraint, exclusion, example, or dependency. */
  kind: S.Literals([
    /** Identify what the task must accomplish. */
    "requirement",
    /** Specify a limit the task must respect. */
    "constraint",
    /** Identify what the task must leave out. */
    "exclusion",
    /** Illustrate the topic with a concrete example. */
    "example",
    /** Identify something the task depends on. */
    "dependency",
  ]),

  /** Use 1-80 lowercase ASCII letters, digits, dots, underscores, or hyphens, starting with a letter. */
  topic: S.String.check(S.isPattern(/^[a-z][a-z0-9._-]{0,79}$/u)),

  /** Provide a nonblank value for the claim's topic. */
  value: text,
});

/** Pair a statement index with a nonblank review question. */
const question = S.Struct({
  /** Supply the zero-based index of the statement prompting the question. */
  at,
  /** Mark an open question that prevents the brief from becoming ready. */
  kind: S.Literal("question"),
  /** Provide nonblank text for the reviewer's question. */
  question: text,
});

/** Interpret a statement as a claim, question, or background context. */
const reading = S.Union([
  /** Assign the statement a claim category, topic, and nonblank value. */
  claim,
  /** Raise an unresolved question about the source statement. */
  question,
  /** Record background context without making a claim or raising a question. */
  S.Struct({
    /** Identify the background statement by its zero-based index. */
    at,
    /** Count the statement toward review coverage as context alone. */
    kind: S.Literal("context"),
  }),
]);

/** Supply a version string and a list of statement interpretations. */
const review = S.Struct({
  /** Identify the exact source version the review covers. */
  version: S.String,
  /** Supply a list of interpretations, each citing a statement index. */
  entries: S.Array(reading),
});

/** Validate the review response before trusting extracted task constraints. */
const decode = S.decodeUnknownResult(review, {
  onExcessProperty: "error",
});

/** Trusted interpretation of one verbatim statement. Topics are single-valued decision slots. */
export type Reading = typeof reading.Type;

/** A reviewer must bind every selection to the exact version and statement index. */
export type BriefReview = typeof review.Type;

/** Supply a quote, source URL, hash, section, line number, and optional field name. */
type Statement = {
  /** Provide the URL of the issue or comment containing the statement. */
  url: string;

  /** Supply the source record's hash for the quoted statement. */
  hash: string;

  /** Identify the quote's source as summary, description, custom field, comment, link, or parent. */
  part:
    /** Attribute the quote to the issue summary. */
    | "summary"
    /** Attribute the quote to the issue description. */
    | "description"
    /** Identify the quote as a custom field's JSON value. */
    | "field"
    /** Attribute the quote to an issue comment. */
    | "comment"
    /** Quote the linked issue's identifier and relationship type as JSON. */
    | "link"
    /** Use the parent issue's identifier as the quote. */
    | "parent";

  /** Optionally name the custom field that supplied the quote. */
  field?: string;

  /** Supply the statement's line number within its source section. */
  line: number;

  /** Provide the statement's source text without reviewer edits. */
  quote: string;
};

/** Associate a claim's category, topic, and value with a statement index. */
type Claim = typeof claim.Type;

/**
 * Identify the statement covered by a claim or reading.
 * @param reading - One validated review entry.
 * @returns Its zero-based statement position before any deduplication.
 */
function statementIndex(reading: Reading) {
  return reading.at;
}

/** Return the topic and its distinct statement indices in first-seen order. */
function citations(topic: string, claims: Claim[]) {
  return {
    topic,
    citations: [...new Set(claims.map(statementIndex))],
  };
}

/** Detect differing values or a mix of exclusions and non-exclusions. */
function conflicting(claims: Claim[]) {
  /** Extract the claim's value for comparison within its topic. */
  function claimValue({ value }: NonNullable<typeof claims>[number]) {
    return value;
  }

  /** Compare the values supplied by the claims. */
  function claimedValues() {
    return claims.map(claimValue);
  }

  const values = new Set(claimedValues());

  /** Match claims that identify exclusions from the task. */
  function isExclusionClaim({ kind }: NonNullable<typeof claims>[number]) {
    return kind === "exclusion";
  }

  /** Determine whether the topic contains at least one exclusion. */
  function detectExclusions() {
    return claims.some(isExclusionClaim);
  }

  const excluded = detectExclusions();

  /** Match every claim category other than exclusion. */
  function isNonExclusionClaim({ kind }: NonNullable<typeof claims>[number]) {
    return kind !== "exclusion";
  }

  // The same value cannot be both required and excluded.
  return values.size > 1 || (excluded && claims.some(isNonExclusionClaim));
}

/** Report each disputed topic with the distinct statement indices its claims cite. */
function conflicts(entries: readonly Reading[]) {
  /** Match readings that include a claim topic. */
  function hasClaimTopic(entry: NonNullable<typeof entries>[number]) {
    return "topic" in entry;
  }

  /** Collect claims while leaving out questions and context. */
  function selectTopicClaims() {
    return entries.filter(hasClaimTopic);
  }

  const claims = selectTopicClaims();

  /** Return the topic that determines the claim's group. */
  function claimTopic(entry: (typeof claims)[number]) {
    return entry.topic;
  }

  /** Group claims that share the same topic for conflict detection. */
  function groupClaimsByTopic() {
    return Map.groupBy(claims, claimTopic);
  }

  const topics = groupClaimsByTopic();

  /** Return the topic and unique statement indices only when claims conflict. */
  function disputedTopicCitations() {
    const disputedTopics = [...topics];

    /** Return the topic and unique statement indices only when claims conflict. */
    function citeDisputedTopic([topic, group]: NonNullable<typeof disputedTopics>[number]) {
      return conflicting(group) ? [citations(topic, group)] : [];
    }

    return disputedTopics.flatMap(citeDisputedTopic);
  }

  return disputedTopicCitations();
}

/** Group readings; readiness requires full coverage, a requirement, and no questions or conflicts. */
function classify(statements: Statement[], entries: readonly Reading[]) {
  /** Preserve repeated statement references for validation. */
  function reviewedIndices() {
    return entries.map(statementIndex);
  }

  const covered = new Set(reviewedIndices());

  /** Include the index only when no reading covers that statement. */
  function unreviewedStatementIndex(_: Statement, index: number) {
    return covered.has(index) ? [] : [index];
  }

  /** List statement indices that no review entry covers. */
  function collectUnreviewedIndices() {
    return statements.flatMap(unreviewedStatementIndex);
  }

  const unreviewed = collectUnreviewedIndices();

  /** Match entries that raise a review question. */
  function isReviewQuestion(entry: NonNullable<typeof entries>[number]) {
    return entry.kind === "question";
  }

  /** Collect all review questions that block brief readiness. */
  function collectOpenQuestions() {
    return entries.filter(isReviewQuestion);
  }

  const questions = collectOpenQuestions();

  const disputed = conflicts(entries);

  /** Match readings that identify a task requirement. */
  function isRequirement(entry: NonNullable<typeof entries>[number]) {
    return entry.kind === "requirement";
  }

  /** Collect every requirement in its original review order. */
  function collectRequirements() {
    return entries.filter(isRequirement);
  }

  const requirements = collectRequirements();

  /** Release only briefs with requirements and no unresolved review work. */
  function isReadyForDelivery() {
    return requirements.length > 0 && !unreviewed.length && !questions.length && !disputed.length;
  }

  const ready = isReadyForDelivery();

  /** Match readings that identify a task constraint. */
  function isConstraint(entry: NonNullable<typeof entries>[number]) {
    return entry.kind === "constraint";
  }

  /** Collect review entries that specify constraints on the task. */
  function collectConstraints() {
    return entries.filter(isConstraint);
  }

  /** Match readings that classify a statement as an exclusion. */
  function isReviewExclusion(entry: NonNullable<typeof entries>[number]) {
    return entry.kind === "exclusion";
  }

  /** Collect review entries that identify what the task excludes. */
  function collectExclusions() {
    return entries.filter(isReviewExclusion);
  }

  /** Match readings that classify a statement as an example. */
  function isExample(entry: NonNullable<typeof entries>[number]) {
    return entry.kind === "example";
  }

  /** Collect all examples in their original review order. */
  function collectExamples() {
    return entries.filter(isExample);
  }

  /** Match readings that identify a task dependency. */
  function isDependency(entry: NonNullable<typeof entries>[number]) {
    return entry.kind === "dependency";
  }

  /** Collect all dependencies in their original review order. */
  function collectDependencies() {
    return entries.filter(isDependency);
  }

  return {
    ready,
    statements,
    requirements,
    constraints: collectConstraints(),
    exclusions: collectExclusions(),
    examples: collectExamples(),
    dependencies: collectDependencies(),
    questions,
    conflicts: disputed,
    unreviewed,
  };
}

/** Pin a trusted review before doing I/O so later edits cannot change the pending decision. */
export function pinReview(accepted?: BriefReview) {
  if (accepted === undefined) {
    return Result.succeed(undefined);
  }

  const decoded = decode(accepted);

  if (!Result.isSuccess(decoded)) {
    return Result.fail("InvalidReview" as const);
  }

  if (decoded.success.entries.length > 4096) {
    return Result.fail("InvalidReview" as const);
  }

  return Result.succeed(decoded.success);
}

/** A draft cannot authorize a decision. A new review never replaces or edits source quotes. */
export function taskBrief(statements: Statement[], version: string, review?: BriefReview) {
  if (!review) {
    return Result.succeed(classify(statements, []));
  }

  if (version !== review.version) {
    return Result.fail("StaleReview" as const);
  }

  /** Return true when the cited index equals or exceeds the statement count. */
  function exceedsLastStatementIndex({ at }: BriefReview["entries"][number]) {
    return at >= statements.length;
  }

  /** Reject any review entry beyond the available statements. */
  function refersPastLastStatement(entries: BriefReview["entries"]) {
    return entries.some(exceedsLastStatementIndex);
  }

  if (refersPastLastStatement(review.entries)) {
    return Result.fail("InvalidReview" as const);
  }

  return Result.succeed(classify(statements, review.entries));
}
