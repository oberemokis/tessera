import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { studyDocuments } from "../acceptance-study-fixture.ts";
import {
  decodeMatrix,
  type ExecutedCase,
  type MatrixFinding,
  type Row,
} from "../evaluation/acceptance.ts";
import {
  casesOf,
  describeSummary,
  findNamesakes,
  isRefused,
  judgeMatrix,
  matrixPath,
  mayChangeLater,
  outcomeOf,
  type ReportedFile,
  requiredRows,
  type Summary,
  titlePattern,
  vitestArguments,
} from "./acceptance-check.ts";

/** Receive one state that a Vitest report can give a case. */
type ReportedStatus = ReportedFile["assertionResults"][number]["status"];

/** Pair a state of the report with the outcome that the matrix compares. */
type StatusCase = {
  /** Name the state of the report. */
  readonly status: ReportedStatus;

  /** Name the expected outcome. */
  readonly outcome: ExecutedCase["status"];
};

const statusCases: StatusCase[] = [
  {
    status: "passed",
    outcome: "passed",
  },
  {
    status: "failed",
    outcome: "failed",
  },
  {
    status: "skipped",
    outcome: "skipped",
  },
  {
    status: "pending",
    outcome: "skipped",
  },
  {
    status: "todo",
    outcome: "skipped",
  },
];

/** Expect this outcome of a case. */
function expectOutcome(observed: ExecutedCase["status"], outcome: ExecutedCase["status"]) {
  expect(observed).toBe(outcome);
}

/** Check the outcome of one state. */
function namesOutcome({ status, outcome }: StatusCase) {
  expectOutcome(
    outcomeOf({
      status,
    }),
    outcome,
  );
}

test.each(statusCases)("a case with the state $status counts as $outcome", namesOutcome);

const limitFinding: MatrixFinding = {
  kind: "limit",
  id: "AC-01/live-route",
};

/** Pair the end of Vitest and the findings with the answer of the command. */
type RefusedCase = {
  /** Supply the exit code of Vitest. */
  readonly exitCode: number;

  /** Supply the findings about the matrix. */
  readonly findings: readonly MatrixFinding[];

  /** Tell whether the command ends with an error. */
  readonly refused: boolean;
};

const refusedCases: RefusedCase[] = [
  {
    exitCode: 0,
    findings: [],
    refused: false,
  },
  {
    exitCode: 0,
    findings: [limitFinding],
    refused: true,
  },
  {
    exitCode: 1,
    findings: [],
    refused: true,
  },
  {
    exitCode: 1,
    findings: [limitFinding],
    refused: true,
  },
];

/** Expect this answer of the command. */
function expectRefused(observed: boolean, refused: boolean) {
  expect(observed).toBe(refused);
}

/** Check whether one end refuses the publication. */
function decidesRefusal({ exitCode, findings, refused }: RefusedCase) {
  const observed = isRefused({
    exitCode,
    verdict: {
      passed: [],
      gaps: [],
      findings,
    },
  });

  expectRefused(observed, refused);
}

test.each(refusedCases)(
  "the exit code $exitCode with the findings $findings gives refused $refused",
  decidesRefusal,
);

/** Pair a changed path with whether it may differ from the tested commit. */
type PathCase = {
  /** Name the path. */
  readonly path: string;

  /** Tell whether it may change. */
  readonly may: boolean;
};

/** Refuse a document of the study, although it can lie under `docs/`. */
function studyCase(path: string): PathCase {
  return {
    path,
    may: false,
  };
}

const pathCases: PathCase[] = [
  {
    path: "docs/tasks/README.md",
    may: true,
  },
  {
    path: "evaluation/acceptance.json",
    may: true,
  },
  {
    path: "evaluation/acceptance-live.json",
    may: true,
  },
  ...studyDocuments.map(studyCase),
  {
    path: "acceptance.ts",
    may: false,
  },
  {
    path: "acceptance.test.ts",
    may: false,
  },
  {
    path: "package.json",
    may: false,
  },
  {
    path: "evaluation/acceptance.ts",
    may: false,
  },
];

/** Expect whether the file may change. */
function expectMayChange(observed: boolean, may: boolean) {
  expect(observed).toBe(may);
}

/** Check one changed path. */
function judgesPath({ path, may }: PathCase) {
  expectMayChange(mayChangeLater(path), may);
}

test.each(pathCases)("$path has mayChangeLater $may", judgesPath);

const trackedFiles = ["acceptance.test.ts", "evaluation/acceptance.test.ts", "package.json"];

/** Pair the files of the matrix with the other files that they would select. */
type NamesakeCase = {
  /** Describe the named files in the title of the case. */
  readonly situation: string;

  /** Supply the files that the matrix names. */
  readonly files: readonly string[];

  /** Supply the files to exclude. */
  readonly namesakes: readonly string[];
};

const namesakeCases: NamesakeCase[] = [
  {
    situation: "only the file at the root",
    files: ["acceptance.test.ts"],
    namesakes: ["evaluation/acceptance.test.ts"],
  },
  {
    situation: "both files",
    files: ["acceptance.test.ts", "evaluation/acceptance.test.ts"],
    namesakes: [],
  },
];

/** Expect these files to exclude. */
function expectNamesakes(observed: readonly string[], namesakes: readonly string[]) {
  expect(observed).toEqual(namesakes);
}

/** Check the files that one matrix would select by accident. */
function findsNamesakes({ files, namesakes }: NamesakeCase) {
  expectNamesakes(findNamesakes(files, trackedFiles), namesakes);
}

test.each(namesakeCases)(
  "a matrix that names $situation excludes the other files that it would select",
  findsNamesakes,
);

const suiteName = "Suite";

const caseName = "keeps a.b (all) [0] costs $5 > 4";

/** Write the title as the report of Vitest does. */
const reportTitle = `${suiteName} ${caseName}`;

/** Write the title as Vitest compares it with the pattern. */
const patternTitle = `${suiteName} > ${caseName}`;

const otherTitle = "Other reads one file";

/** Supply titles that an unescaped or unbounded expression would also match. */
const strangers = [
  `${reportTitle} again`,
  `again ${reportTitle}`,
  `${otherTitle} again`,
  `again ${otherTitle}`,
  "Suite keeps axb (all) [0] costs $5 > 4",
  "Suite keeps a.b all [0] costs $5 > 4",
  "Suite keeps a.b (all) 0 costs $5 > 4",
  "Suite keeps a.b (all) [0] costs 5 > 4",
];

/** Keep the titles that an expression matches. */
function matchedBy(source: string, titles: readonly string[]) {
  const pattern = new RegExp(source, "u");

  return titles.filter((title) => pattern.test(title));
}

/** Expect exactly these titles to match. */
function expectMatched(observed: readonly string[], titles: readonly string[]) {
  expect(observed).toEqual(titles);
}

/** Check that a pattern selects the named titles in both spellings and nothing else. */
function matchesNamedTitles() {
  const source = titlePattern([reportTitle, otherTitle]);

  const observed = matchedBy(source, [reportTitle, patternTitle, otherTitle, ...strangers]);

  expectMatched(observed, [reportTitle, patternTitle, otherTitle]);
}

test("a title pattern matches the named titles alone, with either separator", matchesNamedTitles);

/** Build a controlled row that test cases prove. */
function caseRow(id: string, file: string, title: string): Row {
  return {
    id,
    criterion: "AC-01",
    claim: "The case proves the claim.",
    run: "controlled",
    proof: {
      kind: "case",
      file,
      titles: [title],
    },
    limit: null,
  };
}

const gapRow: Row = {
  id: "AC-01/gap",
  criterion: "AC-01",
  claim: "Nothing proves this claim yet.",
  run: "controlled",
  proof: {
    kind: "gap",
    reason: "No case exists.",
  },
  limit: null,
};

const caseRows = [
  caseRow("AC-01/first", "acceptance.test.ts", "Suite first (a)"),
  caseRow("AC-01/second", "acceptance.test.ts", "Suite second"),
  gapRow,
  caseRow("AC-01/third", "harness.test.ts", "Suite third"),
];

const namedTitles = ["Suite first (a)", "Suite second", "Suite third"];

/** Separate the pattern from the other arguments and try it on the titles. */
function readArguments(given: readonly string[]) {
  const flag = "--testNamePattern=";

  const source = given.find((argument) => argument.startsWith(flag))?.slice(flag.length) ?? "";

  return {
    others: given.filter((argument) => !argument.startsWith(flag)),
    matched: matchedBy(source, [...namedTitles, "Suite fourth"]),
  };
}

/** Expect each file once, the exclusion, the report and a pattern of every title. */
function expectArguments(observed: ReturnType<typeof readArguments>) {
  expect(observed).toEqual({
    others: [
      "acceptance.test.ts",
      "harness.test.ts",
      "--exclude=evaluation/acceptance.test.ts",
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=/report.json",
    ],
    matched: namedTitles,
  });
}

/** Check the arguments of three proofs in two files. */
function selectsNamedCases() {
  expectArguments(readArguments(vitestArguments(caseRows, trackedFiles, "/report.json")));
}

test("Vitest receives each named file once and a pattern of every title", selectsNamedCases);

const reportedFile: ReportedFile = {
  name: "/repository/evaluation/acceptance.test.ts",
  status: "failed",
  assertionResults: [
    {
      fullName: "Suite first",
      status: "passed",
      meta: {},
    },
    {
      fullName: "Suite second",
      status: "pending",
      meta: {},
    },
  ],
};

/** Expect the path below the root and the full title of every case. */
function expectCases(observed: readonly ExecutedCase[]) {
  expect(observed).toEqual([
    {
      file: "evaluation/acceptance.test.ts",
      title: "Suite first",
      status: "passed",
    },
    {
      file: "evaluation/acceptance.test.ts",
      title: "Suite second",
      status: "skipped",
    },
  ]);
}

/** Check what the matrix compares of a reported file. */
function listsCases() {
  expectCases(casesOf("/repository", reportedFile));
}

test("the cases of a report are listed by their path in the repository", listsCases);

const testedRevision = "a".repeat(40);

const recordPath = "evaluation/acceptance-live.json";

const limitedRow: Row = {
  ...caseRow("AC-01/limited", "acceptance.test.ts", "Suite first"),
  limit: "The test supplies the answers.",
};

const liveRow: Row = {
  id: "AC-01/live",
  criterion: "AC-01",
  claim: "A real run delivers.",
  run: "live",
  proof: {
    kind: "record",
    path: recordPath,
    digest: "c".repeat(64),
    shows: "route",
  },
  limit: null,
};

/** Supply the record of the live row, of which the summary reads the path and the model. */
const liveRecord: Summary["records"][number] = {
  path: recordPath,
  digest: "c".repeat(64),
  revision: testedRevision,
  outcome: "accepted",
  model: "claude-agent/controlled",
  change: null,
  route: null,
  study: null,
  requestsComplete: true,
  versions: {
    bun: "1.0.0",
    node: "2.0.0",
    git: "3.0.0",
    postgres: "4.0.0",
    orca: "5.0.0",
    openCode: "6.0.0",
  },
};

/** Pair one finding with the line that explains it. */
type LineCase = {
  /** Supply the finding. */
  readonly finding: MatrixFinding;

  /** Supply the whole line. */
  readonly line: string;
};

const lineCases: LineCase[] = [
  {
    finding: {
      kind: "missing",
      id: "AC-01/a",
    },
    line: "- AC-01/a: the matrix has no row with this required ID",
  },
  {
    finding: {
      kind: "repeated",
      id: "AC-01/b",
    },
    line: "- AC-01/b: several rows have this ID",
  },
  {
    finding: {
      kind: "requirement",
      id: "AC-01/c",
      shows: "study",
    },
    line: '- AC-01/c: the row must be live, and its record must show "study"',
  },
  {
    finding: {
      kind: "title",
      id: "AC-01/d",
      title: "Suite d",
      matches: 2,
    },
    line: '- AC-01/d: 2 cases instead of one have the title "Suite d"',
  },
  {
    finding: {
      kind: "case",
      id: "AC-01/e",
      title: "Suite e",
      status: "failed",
    },
    line: '- AC-01/e: the case "Suite e" failed',
  },
  {
    finding: {
      kind: "case",
      id: "AC-01/f",
      title: "Suite f",
      status: "skipped",
    },
    line: '- AC-01/f: the case "Suite f" did not run',
  },
  {
    finding: {
      kind: "proofKind",
      id: "AC-01/g",
      run: "controlled",
    },
    line: "- AC-01/g: a controlled row needs test cases, not the record of a live run",
  },
  {
    finding: {
      kind: "proofKind",
      id: "AC-01/h",
      run: "live",
    },
    line: "- AC-01/h: a live row needs the record of a live run, not test cases",
  },
  {
    finding: {
      kind: "record",
      id: "AC-01/i",
      reason: "absent",
    },
    line: "- AC-01/i: Git tracks no record at the path of the row",
  },
  {
    finding: {
      kind: "record",
      id: "AC-01/j",
      reason: "digest",
    },
    line: "- AC-01/j: the record has other bytes than the row names",
  },
  {
    finding: {
      kind: "record",
      id: "AC-01/k",
      reason: "revision",
    },
    line: "- AC-01/k: the record names another commit than the tested one",
  },
  {
    finding: {
      kind: "record",
      id: "AC-01/l",
      reason: "outcome",
    },
    line: "- AC-01/l: the run was not accepted, or its record does not show what the row selects",
  },
  {
    finding: {
      kind: "limit",
      id: "AC-01/m",
    },
    line: "- AC-01/m: the row does not state what its record leaves open",
  },
];

/** Print a summary with two passed rows, one gap and these findings. */
function summaryOf(findings: readonly MatrixFinding[]) {
  return describeSummary({
    tested: testedRevision,
    exitCode: 0,
    rows: [limitedRow, liveRow, gapRow],
    records: [liveRecord],
    verdict: {
      passed: ["AC-01/limited", "AC-01/live"],
      gaps: [
        {
          id: "AC-01/gap",
          reason: "No case exists.",
        },
      ],
      findings,
    },
  });
}

/** Expect the whole text of a summary. */
function expectSummary(observed: string, lines: readonly string[]) {
  expect(observed.split("\n")).toEqual(lines);
}

/** Check the whole summary with one finding of every kind that needs no later code. */
function printsSummary() {
  const observed = summaryOf(lineCases.map(({ finding }) => finding));

  expectSummary(observed, [
    `Final acceptance at ${testedRevision}`,
    "Vitest ended with exit code 0",
    "",
    "Passed: 2",
    "- AC-01/limited",
    "  Leaves open: The test supplies the answers.",
    "- AC-01/live (model claude-agent/controlled)",
    "",
    "Gaps, not counted as passed: 1",
    "- AC-01/gap: No case exists.",
    "",
    `Findings: ${lineCases.length}`,
    ...lineCases.map(({ line }) => line),
  ]);
}

test("the summary lists the passed rows, the gaps and every finding", printsSummary);

/** Expect this line among the findings. */
function expectLine(observed: string, pattern: RegExp) {
  expect(observed.split("\n").at(-1)).toMatch(pattern);
}

/** Check the explanation of a live row where a controlled one is required. */
function explainsControlled() {
  const observed = summaryOf([
    {
      kind: "controlled",
      id: "AC-01/n",
    },
  ]);

  expectLine(observed, /^- AC-01\/n: .*controlled/u);
}

test("the summary explains a required row that is not controlled", explainsControlled);

/** Check the explanation of a row under another criterion than its ID. */
function explainsCriterion() {
  const observed = summaryOf([
    {
      kind: "criterion",
      id: "AC-01/o",
    },
  ]);

  expectLine(observed, /^- AC-01\/o: .*criterion/u);
}

test("the summary explains a row whose criterion is not that of its ID", explainsCriterion);

/** Name the ID of a requirement. */
function idOf(requirement: (typeof requiredRows)[number]) {
  return typeof requirement === "string" ? requirement : requirement.id;
}

/** Expect one missing row for each requirement, and nothing else. */
function expectAllMissing(observed: ReturnType<typeof judgeMatrix>) {
  // A refusal is an error object, so each list is compared on its own.
  expect(observed.passed).toEqual([]);

  expect(observed.gaps).toEqual([]);

  expect(observed.findings).toEqual(
    requiredRows.map((requirement) => ({
      kind: "missing",
      id: idOf(requirement),
    })),
  );

  expect(observed.findings).toHaveLength(47);
}

/** Check that the command requires its rows of an empty matrix. */
function requiresRows() {
  const observed = judgeMatrix(
    [],
    {
      cases: [],
      records: [],
    },
    testedRevision,
  );

  expectAllMissing(observed);
}

/** Expect the matrix and the command to name the same IDs. */
function expectSameIds(observed: readonly string[], required: readonly string[]) {
  expect(observed).toHaveLength(47);

  expect(required).toHaveLength(47);

  expect(new Set(observed)).toEqual(new Set(required));
}

/** Check that the command requires exactly the rows of the published matrix. */
function requiresPublishedRows() {
  const text = readFileSync(join(import.meta.dirname, "..", matrixPath), "utf8");

  expectSameIds(
    decodeMatrix(text).map(({ id }) => id),
    requiredRows.map(idOf),
  );
}

/** Check the rows that no caller of the command can leave out. */
function judgesRequiredRows() {
  test("an empty matrix misses every required row", requiresRows);

  test("the published matrix holds exactly the required rows", requiresPublishedRows);
}

describe("the required rows", judgesRequiredRows);
