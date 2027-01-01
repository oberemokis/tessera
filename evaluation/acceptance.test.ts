import { Result } from "effect";
import { describe, expect, it, test } from "vitest";
import {
  type CheckedMatrix,
  checkMatrix,
  type Claim,
  decodeMatrix,
  decodeRecord,
  type ExecutedCase,
  type LiveRecord,
  type MatrixFinding,
  type Requirement,
  type Results,
  type Row,
} from "./acceptance.ts";

const revision = "a".repeat(40);

const otherRevision = "b".repeat(40);

const recordDigest = "c".repeat(64);

const recordPath = "evaluation/records/install.md";

const routeTitle = "the route delivers one change";

const studyTitle = "the study finishes without a change";

const routeRow: Row = {
  id: "AC-01/route",
  criterion: "AC-01",
  claim: "The route delivers one change.",
  run: "controlled",
  proof: {
    kind: "case",
    file: "acceptance.test.ts",
    titles: [routeTitle],
  },
  limit: null,
};

const studyRow: Row = {
  id: "AC-01/study",
  criterion: "AC-01",
  claim: "A study finishes without a change.",
  run: "controlled",
  proof: {
    kind: "case",
    file: "acceptance.test.ts",
    titles: [studyTitle],
  },
  limit: null,
};

/** Name the record of the installation row, apart from what the record must show. */
const installProof = {
  kind: "record",
  path: recordPath,
  digest: recordDigest,
} as const;

const installRow: Row = {
  id: "AC-01/clean-install",
  criterion: "AC-01",
  claim: "A person completed a clean installation.",
  run: "live",
  proof: {
    ...installProof,
    shows: "installation",
  },
  limit: "One machine and one operating system.",
};

const routeCase: ExecutedCase = {
  file: "acceptance.test.ts",
  title: routeTitle,
  status: "passed",
};

const studyCase: ExecutedCase = {
  file: "acceptance.test.ts",
  title: studyTitle,
  status: "passed",
};

/** Name a version of every tool that a record tells about. */
const versions = {
  bun: "1.0.0",
  node: "2.0.0",
  git: "3.0.0",
  postgres: "4.0.0",
  orca: "5.0.0",
  openCode: "6.0.0",
};

const installRecord: LiveRecord = {
  path: recordPath,
  digest: recordDigest,
  revision,
  outcome: "accepted",
  change: null,
  route: null,
  study: null,
  requestsComplete: true,
  versions,
};

/** Hold everything that the checker receives, so that a case can change exactly one part. */
type Matrix = {
  /** List the rows under check. */
  readonly rows: readonly Row[];

  /** Supply what the rows are compared with. */
  readonly results: Results;
};

const complete: Matrix = {
  rows: [routeRow, studyRow, installRow],
  results: {
    required: requiredShowing("installation"),
    cases: [routeCase, studyCase],
    records: [installRecord],
  },
};

const everyRow = ["AC-01/route", "AC-01/study", "AC-01/clean-install"];

const besideRoute = ["AC-01/study", "AC-01/clean-install"];

const besideStudy = ["AC-01/route", "AC-01/clean-install"];

const besideInstall = ["AC-01/route", "AC-01/study"];

/** Require two controlled rows and the installation row as a live row that shows this claim. */
function requiredShowing(shows: Claim): Requirement[] {
  return [
    "AC-01/route",
    "AC-01/study",
    {
      id: "AC-01/clean-install",
      shows,
    },
  ];
}

/** Put other rows into the complete matrix. */
function withRows(...rows: Row[]): Matrix {
  return {
    ...complete,
    rows,
  };
}

/** Put other results into the complete matrix. */
function withResults(results: Partial<Results>): Matrix {
  return {
    ...complete,
    results: {
      ...complete.results,
      ...results,
    },
  };
}

/** Check a matrix against the one revision of this file. */
function check({ rows, results }: Matrix) {
  return checkMatrix(rows, results, revision);
}

/** Receive what the checker answered. */
type Observed = ReturnType<typeof check>;

/** Require a refusal with exactly these findings, passed rows and gaps. */
function expectRefused(
  observed: Observed,
  findings: MatrixFinding[],
  passed: string[],
  gaps: CheckedMatrix["gaps"] = [],
) {
  const refusal = Result.isFailure(observed) ? observed.failure : undefined;

  // Plain data lets every list take part, whatever the equality of two errors compares.
  expect({
    findings: refusal?.findings,
    passed: refusal?.passed,
    gaps: refusal?.gaps,
  }).toEqual({
    findings,
    passed,
    gaps,
  });
}

/** Require success with exactly these passed rows and gaps. */
function expectChecked(observed: Observed, passed: string[], gaps: CheckedMatrix["gaps"] = []) {
  expect(observed).toEqual(
    Result.succeed({
      passed,
      gaps,
    }),
  );
}

/** Require that every row of the matrix passes and that none is a gap. */
function expectAllPassed(observed: Observed) {
  expectChecked(observed, everyRow);
}

/** Check the matrix in which nothing is wrong. */
function passesCompleteMatrix() {
  expectAllPassed(check(complete));
}

test("a complete matrix passes every row and lists no gap", passesCompleteMatrix);

/** Check a matrix that lacks the study row. */
function reportsMissingRow() {
  expectRefused(
    check(withRows(routeRow, installRow)),
    [
      {
        kind: "missing",
        id: "AC-01/study",
      },
    ],
    besideStudy,
  );
}

test("a required ID without a row is a missing finding", reportsMissingRow);

/** Check a matrix that holds the study row three times. */
function reportsRepeatedRow() {
  expectRefused(
    check(withRows(routeRow, studyRow, studyRow, studyRow, installRow)),
    [
      {
        kind: "repeated",
        id: "AC-01/study",
      },
    ],
    besideStudy,
  );
}

test("an ID on several rows is one repeated finding", reportsRepeatedRow);

const otherFileCase: ExecutedCase = {
  ...routeCase,
  file: "evaluation/acceptance.test.ts",
};

const suiteCase: ExecutedCase = {
  ...routeCase,
  title: `a suite ${routeTitle}`,
};

const longerCase: ExecutedCase = {
  ...routeCase,
  title: `${routeTitle} to the target`,
};

/** Pair the executed cases with the number that the route title matches. */
type TitleCase = {
  /** Describe the matching cases in the title of the case. */
  readonly situation: string;

  /** Supply the executed cases. */
  readonly cases: readonly ExecutedCase[];

  /** Count the cases that the route title names. */
  readonly matches: number;
};

const titleCases: TitleCase[] = [
  {
    situation: "no case",
    cases: [studyCase],
    matches: 0,
  },
  {
    situation: "only a case of another file",
    cases: [otherFileCase, studyCase],
    matches: 0,
  },
  {
    situation: "only the end of a longer title",
    cases: [suiteCase, studyCase],
    matches: 0,
  },
  {
    situation: "only the start of a longer title",
    cases: [longerCase, studyCase],
    matches: 0,
  },
  {
    situation: "two cases",
    cases: [routeCase, routeCase, studyCase],
    matches: 2,
  },
];

/** Check that a title must name exactly one case. */
function reportsUnmatchedTitle({ cases, matches }: TitleCase) {
  const matrix = withResults({
    cases,
  });

  expectRefused(
    check(matrix),
    [
      {
        kind: "title",
        id: "AC-01/route",
        title: routeTitle,
        matches,
      },
    ],
    besideRoute,
  );
}

test.each(titleCases)("a title that matches $situation is a title finding", reportsUnmatchedTitle);

/** Pair the title of a case with an outcome that is no success. */
type StatusCase = {
  /** Name the outcome of the matching case. */
  readonly status: "skipped" | "failed";
};

const statusCases: StatusCase[] = [
  {
    status: "skipped",
  },
  {
    status: "failed",
  },
];

/** Check that only a passed case proves its row. */
function reportsUnsuccessfulCase({ status }: StatusCase) {
  const unsuccessful: ExecutedCase = {
    ...routeCase,
    status,
  };

  const matrix = withResults({
    cases: [unsuccessful, studyCase],
  });

  expectRefused(
    check(matrix),
    [
      {
        kind: "case",
        id: "AC-01/route",
        title: routeTitle,
        status,
      },
    ],
    besideRoute,
  );
}

test.each(statusCases)("a $status case is a case finding", reportsUnsuccessfulCase);

const secondTitle = "the route leaves the checkout unchanged";

const twoTitleRow: Row = {
  ...routeRow,
  proof: {
    kind: "case",
    file: "acceptance.test.ts",
    titles: [routeTitle, secondTitle],
  },
};

const secondCase: ExecutedCase = {
  ...routeCase,
  title: secondTitle,
};

/** Check the matrix whose route row has two titles, with these executed cases. */
function checkTwoTitles(cases: readonly ExecutedCase[]) {
  return check({
    rows: [twoTitleRow, studyRow, installRow],
    results: {
      ...complete.results,
      cases,
    },
  });
}

/** Check that a row with two passed titles passes, which is the positive control. */
function passesBothTitles() {
  expectAllPassed(checkTwoTitles([routeCase, secondCase, studyCase]));
}

test("a row whose two titles both passed passes", passesBothTitles);

/** Pair the cases of the second title with the finding that names it. */
type SecondTitleCase = {
  /** Describe the second case in the title of the case. */
  readonly situation: string;

  /** Supply the cases of the second title. */
  readonly seconds: readonly ExecutedCase[];

  /** Name the only finding. */
  readonly finding: MatrixFinding;
};

const secondTitleCases: SecondTitleCase[] = [
  {
    situation: "absent",
    seconds: [],
    finding: {
      kind: "title",
      id: "AC-01/route",
      title: secondTitle,
      matches: 0,
    },
  },
  {
    situation: "skipped",
    seconds: [
      {
        ...secondCase,
        status: "skipped",
      },
    ],
    finding: {
      kind: "case",
      id: "AC-01/route",
      title: secondTitle,
      status: "skipped",
    },
  },
  {
    situation: "failed",
    seconds: [
      {
        ...secondCase,
        status: "failed",
      },
    ],
    finding: {
      kind: "case",
      id: "AC-01/route",
      title: secondTitle,
      status: "failed",
    },
  },
];

/** Check that the second title counts like the first one. */
function reportsSecondTitle({ seconds, finding }: SecondTitleCase) {
  expectRefused(checkTwoTitles([routeCase, ...seconds, studyCase]), [finding], besideRoute);
}

test.each(secondTitleCases)(
  "a row whose second title alone is $situation is refused with that title",
  reportsSecondTitle,
);

/** Pair the found records with the reason why they prove nothing. */
type FoundCase = {
  /** Describe the records in the title of the case. */
  readonly situation: string;

  /** Supply the found records. */
  readonly records: readonly LiveRecord[];

  /** Name the expected reason. */
  readonly reason: "absent" | "digest" | "revision";
};

const foundCases: FoundCase[] = [
  {
    situation: "that was not found",
    records: [],
    reason: "absent",
  },
  {
    situation: "at another path",
    records: [
      {
        ...installRecord,
        path: "evaluation/records/other.md",
      },
    ],
    reason: "absent",
  },
  {
    situation: "with other bytes",
    records: [
      {
        ...installRecord,
        digest: "d".repeat(64),
      },
    ],
    reason: "digest",
  },
  {
    situation: "that names another revision",
    records: [
      {
        ...installRecord,
        revision: otherRevision,
      },
    ],
    reason: "revision",
  },
];

/** Check that the row needs the named record with its bytes and revision. */
function refusesUnusableRecord({ records, reason }: FoundCase) {
  const matrix = withResults({
    records,
  });

  expectRefused(
    check(matrix),
    [
      {
        kind: "record",
        id: "AC-01/clean-install",
        reason,
      },
    ],
    besideInstall,
  );
}

test.each(foundCases)("a live record $situation does not prove its row", refusesUnusableRecord);

const unlimited: Row = {
  ...installRow,
  limit: null,
};

/** Check a record row that states no limit. */
function reportsMissingLimit() {
  expectRefused(
    check(withRows(routeRow, studyRow, unlimited)),
    [
      {
        kind: "limit",
        id: "AC-01/clean-install",
      },
    ],
    besideInstall,
  );
}

test("a procedure without a limit is a limit finding", reportsMissingLimit);

const gapRow: Row = {
  ...studyRow,
  proof: {
    kind: "gap",
    reason: "No study ran yet.",
  },
};

const studyGaps = [
  {
    id: "AC-01/study",
    reason: "No study ran yet.",
  },
];

/** Check a matrix whose study row is a gap. */
function listsGap() {
  expectChecked(check(withRows(routeRow, gapRow, installRow)), besideStudy, studyGaps);
}

test("a gap is listed with its reason and is not counted as passed", listsGap);

/** Check a matrix with a gap and a faulty row. */
function reportsFindingBesideGap() {
  expectRefused(
    check(withRows(routeRow, gapRow, unlimited)),
    [
      {
        kind: "limit",
        id: "AC-01/clean-install",
      },
    ],
    ["AC-01/route"],
    studyGaps,
  );
}

test("a gap hides no finding of another row", reportsFindingBesideGap);

/** Check a matrix with three faults at once. */
function reportsEveryFinding() {
  const failedRoute: ExecutedCase = {
    ...routeCase,
    status: "failed",
  };

  const matrix: Matrix = {
    rows: [routeRow, unlimited],
    results: {
      ...complete.results,
      cases: [failedRoute, studyCase],
    },
  };

  expectRefused(
    check(matrix),
    [
      {
        kind: "missing",
        id: "AC-01/study",
      },
      {
        kind: "case",
        id: "AC-01/route",
        title: routeTitle,
        status: "failed",
      },
      {
        kind: "limit",
        id: "AC-01/clean-install",
      },
    ],
    [],
  );
}

test(
  "every finding is reported at once, missing IDs first and then in row order",
  reportsEveryFinding,
);

/** Require the installation row with this claim, and put this row in its place. */
function withRequired(row: Row, shows: Claim): Matrix {
  return {
    rows: [routeRow, studyRow, row],
    results: {
      ...complete.results,
      required: requiredShowing(shows),
    },
  };
}

/** Pair a row with the live requirement that it does not meet. */
type RequirementCase = {
  /** Describe the row in the title of the case. */
  readonly situation: string;

  /** Supply the row in the place of the installation row. */
  readonly row: Row;

  /** Name what the record of the row must show. */
  readonly shows: Claim;
};

const unmetRows: RequirementCase[] = [
  {
    situation: "is controlled and proved by cases",
    row: {
      ...installRow,
      run: "controlled",
      proof: {
        kind: "case",
        file: "acceptance.test.ts",
        titles: [routeTitle],
      },
    },
    shows: "installation",
  },
  {
    situation: "is a controlled gap",
    row: {
      ...installRow,
      run: "controlled",
      proof: {
        kind: "gap",
        reason: "No person installed yet.",
      },
    },
    shows: "installation",
  },
  {
    situation: "has a record that shows another claim",
    row: installRow,
    shows: "route",
  },
];

/** Check that a required live row must be live and show the required claim. */
function refusesUnmetRow({ row, shows }: RequirementCase) {
  expectRefused(
    check(withRequired(row, shows)),
    [
      {
        kind: "requirement",
        id: "AC-01/clean-install",
        shows,
      },
    ],
    besideInstall,
  );
}

test.each(unmetRows)(
  "a required live row that $situation is a requirement finding",
  refusesUnmetRow,
);

/** Check the required live row that has the required record. */
function passesMetRow() {
  expectAllPassed(check(withRequired(installRow, "installation")));
}

test("a required live row whose record shows the required claim passes", passesMetRow);

const liveGapRow: Row = {
  ...installRow,
  proof: {
    kind: "gap",
    reason: "No person installed yet.",
  },
};

/** Check the required live row that has no record yet. */
function listsLiveGap() {
  expectChecked(check(withRequired(liveGapRow, "installation")), besideInstall, [
    {
      id: "AC-01/clean-install",
      reason: "No person installed yet.",
    },
  ]);
}

test("a required live row may be a gap until its record exists", listsLiveGap);

/** Describe a live row under an ID that stands for a controlled row. */
type UncontrolledCase = {
  /** Describe the row in the title of the case. */
  readonly situation: string;

  /** Supply the live row. */
  readonly row: Row;
};

const uncontrolledRows: UncontrolledCase[] = [
  {
    situation: "has a record that holds",
    row: installRow,
  },
  {
    situation: "is a gap",
    row: liveGapRow,
  },
];

/** Check that an ID that is required alone accepts no live row. */
function reportsUncontrolledRow({ row }: UncontrolledCase) {
  const matrix: Matrix = {
    rows: [routeRow, studyRow, row],
    results: {
      ...complete.results,
      required: everyRow,
    },
  };

  expectRefused(
    check(matrix),
    [
      {
        kind: "controlled",
        id: "AC-01/clean-install",
      },
    ],
    besideInstall,
  );
}

test.each(uncontrolledRows)(
  "a live row that $situation under an ID required alone is a controlled finding",
  reportsUncontrolledRow,
);

/** Pair a row under another criterion than its ID with the rows that still pass. */
type CriterionCase = {
  /** Describe the row in the title of the case. */
  readonly situation: string;

  /** Supply the complete matrix with the one faulty row. */
  readonly rows: readonly Row[];

  /** Name the faulty row. */
  readonly id: string;

  /** Name the rows that still pass. */
  readonly passed: string[];
};

const misplacedRows: CriterionCase[] = [
  {
    situation: "an AC-01 ID under AC-02",
    rows: [
      routeRow,
      {
        ...studyRow,
        criterion: "AC-02",
      },
      installRow,
    ],
    id: "AC-01/study",
    passed: besideStudy,
  },
  {
    situation: "an AC-02 ID under AC-01",
    rows: [
      ...complete.rows,
      {
        ...studyRow,
        id: "AC-02/extra",
      },
    ],
    id: "AC-02/extra",
    passed: everyRow,
  },
];

/** Check that the criterion of a row is the one that its ID begins with. */
function reportsCriterion({ rows, id, passed }: CriterionCase) {
  expectRefused(
    check(withRows(...rows)),
    [
      {
        kind: "criterion",
        id,
      },
    ],
    passed,
  );
}

test.each(misplacedRows)("$situation is a criterion finding", reportsCriterion);

/** Pair one requirement of the installation row with the record that it gets. */
type RecordCase = {
  /** Describe the record in the title of the case. */
  readonly situation: string;

  /** Select what the row requires. */
  readonly shows: Claim;

  /** Supply the only found record. */
  readonly record: LiveRecord;
};

const commit = "e".repeat(40);

const studyDigest = "f".repeat(64);

const routeRecord: LiveRecord = {
  ...installRecord,
  change: {
    commit,
  },
  route: {
    outcome: "Integrated",
    target: commit,
  },
};

const studyRecord: LiveRecord = {
  ...installRecord,
  study: studyDigest,
};

/** Hold everything that any requirement can ask for. */
const fullRecord: LiveRecord = {
  ...routeRecord,
  study: studyDigest,
};

/** Build the installation row with another requirement. */
function installRowShowing(shows: Claim): Row {
  return {
    ...installRow,
    proof: {
      ...installProof,
      shows,
    },
  };
}

/** Give the installation row this requirement and this record. */
function withShown(shows: Claim, record: LiveRecord): Matrix {
  const { rows, results } = withRequired(installRowShowing(shows), shows);

  return {
    rows,
    results: {
      ...results,
      records: [record],
    },
  };
}

/** Require that the record alone keeps the installation row from passing. */
function expectUnshown(observed: Observed) {
  expectRefused(
    observed,
    [
      {
        kind: "record",
        id: "AC-01/clean-install",
        reason: "outcome",
      },
    ],
    besideInstall,
  );
}

const provingRecords: RecordCase[] = [
  {
    situation: "without change, route and study",
    shows: "installation",
    record: installRecord,
  },
  {
    situation: "with a delivered change and no study",
    shows: "route",
    record: routeRecord,
  },
  {
    situation: "with a study and no route",
    shows: "study",
    record: studyRecord,
  },
  {
    situation: "with a study, an incomplete request count and no version",
    shows: "study",
    record: {
      ...studyRecord,
      requestsComplete: false,
      versions: {
        bun: null,
        node: null,
        git: null,
        postgres: null,
        orca: null,
        openCode: null,
      },
    },
  },
];

/** Check that a record with only what its row selects proves that row. */
function provesItsRow({ shows, record }: RecordCase) {
  expectAllPassed(check(withShown(shows, record)));
}

test.each(provingRecords)("an accepted record $situation proves the $shows row", provesItsRow);

const claims: Claim[] = ["installation", "route", "study"];

const unacceptedOutcomes = ["dry", "refused", "failed", "interrupted"];

/** Check every outcome without success against one requirement. */
function refusesUnacceptedRuns(shows: Claim) {
  /** Check that not even a full record of such a run proves the row. */
  function refusesOutcome(outcome: string) {
    const unaccepted: LiveRecord = {
      ...fullRecord,
      outcome,
    };

    expectUnshown(check(withShown(shows, unaccepted)));
  }

  it.each(unacceptedOutcomes)("refuses a full record of a %s run", refusesOutcome);
}

describe.each(claims)("a row that shows %s", refusesUnacceptedRuns);

const versionNames = ["bun", "node", "git", "postgres", "orca", "openCode"] as const;

/** Leave one version out of an otherwise full record. */
function lacksVersion(name: (typeof versionNames)[number]): RecordCase {
  return {
    situation: `without the version of ${name}`,
    shows: "installation",
    record: {
      ...fullRecord,
      versions: {
        ...versions,
        [name]: null,
      },
    },
  };
}

const unshownRecords: RecordCase[] = [
  {
    situation: "with an incomplete request count",
    shows: "route",
    record: {
      ...fullRecord,
      requestsComplete: false,
    },
  },
  ...versionNames.map(lacksVersion),
  {
    situation: "without a route",
    shows: "route",
    record: {
      ...fullRecord,
      route: null,
    },
  },
  {
    situation: "with a rejected route",
    shows: "route",
    record: {
      ...fullRecord,
      route: {
        outcome: "Rejected",
        target: commit,
      },
    },
  },
  {
    situation: "without a change",
    shows: "route",
    record: {
      ...fullRecord,
      change: null,
    },
  },
  {
    situation: "without a target",
    shows: "route",
    record: {
      ...fullRecord,
      route: {
        outcome: "Integrated",
        target: null,
      },
    },
  },
  {
    situation: "whose target is not the commit of the change",
    shows: "route",
    record: {
      ...fullRecord,
      route: {
        outcome: "Integrated",
        target: otherRevision,
      },
    },
  },
  {
    situation: "without a study",
    shows: "study",
    record: {
      ...fullRecord,
      study: null,
    },
  },
  {
    situation: "whose study is no SHA-256 digest",
    shows: "study",
    record: {
      ...fullRecord,
      study: "f".repeat(63),
    },
  },
];

/** Check that an accepted record without what its row selects proves nothing. */
function refusesUnshownClaim({ shows, record }: RecordCase) {
  expectUnshown(check(withShown(shows, record)));
}

test.each(unshownRecords)(
  "an accepted record $situation does not prove the $shows row",
  refusesUnshownClaim,
);

/** Pair a record that has several faults with the one reason that is reported. */
type ReasonCase = {
  /** List the faults in the title of the case. */
  readonly situation: string;

  /** Supply the only found record. */
  readonly record: LiveRecord;

  /** Name the reason that comes first. */
  readonly reason: "digest" | "revision";
};

const faultyRecords: ReasonCase[] = [
  {
    situation: "digest, revision and outcome",
    record: {
      ...installRecord,
      digest: "d".repeat(64),
      revision: otherRevision,
      outcome: "failed",
    },
    reason: "digest",
  },
  {
    situation: "revision and outcome",
    record: {
      ...installRecord,
      revision: otherRevision,
      outcome: "failed",
    },
    reason: "revision",
  },
];

/** Check that only the first fault of a record is reported. */
function reportsFirstFault({ record, reason }: ReasonCase) {
  const matrix = withResults({
    records: [record],
  });

  expectRefused(
    check(matrix),
    [
      {
        kind: "record",
        id: "AC-01/clean-install",
        reason,
      },
    ],
    besideInstall,
  );
}

test.each(faultyRecords)(
  "a record with a wrong $situation gives only the reason $reason",
  reportsFirstFault,
);

/** Pair a row whose proof does not fit its services with the expected finding. */
type RunCase = {
  /** Describe the row in the title of the case. */
  readonly situation: string;

  /** Supply the complete matrix with the one changed row. */
  readonly rows: readonly Row[];

  /** Name the only finding. */
  readonly finding: MatrixFinding;

  /** Name the rows that still pass. */
  readonly passed: string[];
};

const misfitRows: RunCase[] = [
  {
    situation: "a live row with test cases",
    rows: [
      {
        ...routeRow,
        run: "live",
      },
      studyRow,
      installRow,
    ],
    finding: {
      kind: "proofKind",
      id: "AC-01/route",
      run: "live",
    },
    passed: besideRoute,
  },
  {
    situation: "a controlled row with a record",
    rows: [
      routeRow,
      studyRow,
      {
        ...installRow,
        run: "controlled",
      },
    ],
    finding: {
      kind: "proofKind",
      id: "AC-01/clean-install",
      run: "controlled",
    },
    passed: besideInstall,
  },
];

/** Check that a proof of the wrong kind is refused although it holds otherwise. */
function refusesMisfit({ rows, finding, passed }: RunCase) {
  // No ID is required here, so that no requirement about a row adds its own finding.
  const matrix: Matrix = {
    rows,
    results: {
      ...complete.results,
      required: [],
    },
  };

  expectRefused(check(matrix), [finding], passed);
}

test.each(misfitRows)("$situation is a proofKind finding", refusesMisfit);

/** Require that the decoder returns exactly these rows. */
function expectRows(observed: readonly Row[], rows: readonly Row[]) {
  expect(observed).toEqual(rows);
}

/** Check every form of a valid row, which is the positive control of the refused inputs. */
function readsValidRows() {
  const rows = [...complete.rows, installRowShowing("route"), installRowShowing("study"), gapRow];

  expectRows(decodeMatrix(JSON.stringify(rows)), rows);
}

test("the decoder of the matrix reads every form of a valid row", readsValidRows);

/** Describe an input that is no row. */
type InvalidRow = {
  /** Name the fault in the title of the case. */
  readonly situation: string;

  /** Supply a valid row with this one fault. */
  readonly input: unknown;
};

const invalidRows: InvalidRow[] = [
  {
    situation: "no titles",
    input: {
      ...routeRow,
      proof: {
        kind: "case",
        file: "acceptance.test.ts",
        titles: [],
      },
    },
  },
  {
    situation: "two equal titles",
    input: {
      ...routeRow,
      proof: {
        kind: "case",
        file: "acceptance.test.ts",
        titles: [routeTitle, routeTitle],
      },
    },
  },
  {
    situation: "a blank gap reason",
    input: {
      ...studyRow,
      proof: {
        kind: "gap",
        reason: " ",
      },
    },
  },
  {
    situation: "a malformed ID",
    input: {
      ...studyRow,
      id: "AC-01/study_1",
    },
  },
  {
    situation: "an unknown value of shows",
    input: {
      ...installRow,
      proof: {
        ...installProof,
        shows: "review",
      },
    },
  },
  {
    situation: "a record proof without shows",
    input: {
      ...installRow,
      proof: installProof,
    },
  },
  {
    situation: "an unknown member",
    input: {
      ...routeRow,
      note: "No member of a row.",
    },
  },
];

/** Require that the decoder threw instead of reading the input. */
function expectThrown(observed: Result.Result<unknown, unknown>) {
  expect(Result.isFailure(observed)).toBe(true);
}

/** Check that the decoder throws instead of reading the input. */
function refusesInput({ input }: InvalidRow) {
  /** Read a matrix whose second row is faulty. */
  function readInput() {
    return decodeMatrix(JSON.stringify([studyRow, input]));
  }

  expectThrown(Result.try(readInput));
}

test.each(invalidRows)("the decoder of the matrix refuses a row with $situation", refusesInput);

/** Describe every member of a record that the checker reads. One version is unknown. */
const recordContent = {
  schemaVersion: 1,
  revision,
  outcome: "accepted",
  model: "claude-agent/controlled",
  change: {
    commit,
  },
  route: {
    outcome: "Integrated",
    target: commit,
  },
  study: studyDigest,
  requestsComplete: true,
  versions: {
    ...versions,
    openCode: null,
  },
};

/** Require exactly this content of a record. */
function expectContent(observed: unknown, content: unknown) {
  expect(observed).toEqual(content);
}

/** Check a valid record with one unknown member, which is the positive control. */
function readsValidRecord() {
  const text = JSON.stringify({
    ...recordContent,
    note: "No member that the checker reads.",
  });

  expectContent(decodeRecord(text), recordContent);
}

test("the decoder of a record reads its content and ignores other members", readsValidRecord);

/** Describe an input that is no record. */
type InvalidRecord = {
  /** Name the fault in the title of the case. */
  readonly situation: string;

  /** Supply a valid record with this one fault. */
  readonly input: object;
};

const invalidRecords: InvalidRecord[] = [
  {
    situation: "another schema version",
    input: {
      ...recordContent,
      schemaVersion: 2,
    },
  },
  {
    situation: "a revision of 39 digits",
    input: {
      ...recordContent,
      revision: "a".repeat(39),
    },
  },
  {
    situation: "no outcome",
    // JSON text leaves out a member without a value.
    input: {
      ...recordContent,
      outcome: undefined,
    },
  },
  {
    situation: "no version of Orca",
    input: {
      ...recordContent,
      versions: {
        ...recordContent.versions,
        orca: undefined,
      },
    },
  },
];

/** Check that the decoder throws instead of reading the record. */
function refusesRecord({ input }: InvalidRecord) {
  /** Read the faulty record. */
  function readInput() {
    return decodeRecord(JSON.stringify(input));
  }

  expectThrown(Result.try(readInput));
}

test.each(invalidRecords)("the decoder of a record refuses $situation", refusesRecord);
