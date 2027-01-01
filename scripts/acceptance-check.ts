/**
 * The rules of the matrix command: which rows the matrix needs, what may change after the tested
 * commit, which cases Vitest runs and what the command prints. Importing this file starts nothing, and
 * nothing here starts a process, reads a file or calls Git. The command itself is
 * `scripts/check-acceptance.ts`.
 */
import { relative } from "node:path";
import { Result } from "effect";
import { studyDocuments } from "../acceptance-study-fixture.ts";
import {
  type CheckedMatrix,
  checkMatrix,
  type decodeRecord,
  type ExecutedCase,
  type LiveRecord,
  type MatrixFinding,
  type Requirement,
  type Results,
  type Row,
} from "../evaluation/acceptance.ts";
import type { TestReport } from "./test-report.ts";

/** Name the matrix, relative to the repository. */
export const matrixPath = "evaluation/acceptance.json";

/** Name the files outside of `docs/` that may change after the tested commit. */
const laterFiles = [matrixPath, "evaluation/acceptance-live.json"];

/**
 * Name the documents that the study reads. Its cases read them too, so after a change they would run
 * with another text than the tested commit had.
 */
const studySources: readonly string[] = studyDocuments;

/** Require these rows, so that a removed row is noticed and no live row becomes a weaker one. */
export const requiredRows: readonly Requirement[] = [
  "AC-01/start-from-command-line",
  "AC-01/start-from-plugin",
  "AC-01/orca-terminal",
  "AC-01/refused-review",
  "AC-01/review-of-another-change",
  "AC-01/refused-delivery",
  "AC-01/study",
  "AC-01/refused-study",
  {
    id: "AC-01/live-installation",
    shows: "installation",
  },
  {
    id: "AC-01/live-route",
    shows: "route",
  },
  {
    id: "AC-01/live-study",
    shows: "study",
  },
  "AC-02/crash-around-dispatch",
  "AC-02/lost-session-id",
  "AC-02/lost-dispatch-reply",
  "AC-02/lost-check-reply",
  "AC-02/reconnect",
  "AC-02/missed-observations",
  "AC-02/duplicate-observers",
  "AC-02/cancel-active-work",
  "AC-02/pause-before-work",
  "AC-02/edit-after-crash",
  "AC-02/inconclusive-evaluation",
  "AC-02/retry-exhaustion",
  "AC-02/usage-limit",
  "AC-02/time-limit",
  "AC-02/child-limit",
  "AC-02/lost-start-response",
  "AC-02/lost-start-response-mcp",
  "AC-02/lost-start-response-issue",
  "AC-02/conflicting-decisions",
  "AC-02/competing-answers",
  "AC-02/invalid-transition",
  "AC-02/event-order",
  "AC-02/access-revoked-during-work",
  "AC-02/access-revoked-at-delivery",
  "AC-02/denied-delivery-replay",
  "AC-02/lost-delivery-reply",
  "AC-02/conflicting-edits",
  "AC-02/edit-before-commit",
  "AC-02/edit-during-review",
  "AC-02/study-of-changed-project",
  "AC-02/missing-artifact",
  "AC-02/damaged-artifact",
  "AC-02/missing-commit",
  "AC-02/stale-restore",
  "AC-02/restored-session",
  "AC-02/incompatible-workflow-version",
];

/** Explain each reason against a record. */
const recordProblems = {
  absent: "Git tracks no record at the path of the row",
  digest: "the record has other bytes than the row names",
  revision: "the record names another commit than the tested one",
  outcome: "the run was not accepted, or its record does not show what the row selects",
};

/** Explain which proof a row needs for the services that it names. */
const neededProofs = {
  controlled: "a controlled row needs test cases, not the record of a live run",
  live: "a live row needs the record of a live run, not test cases",
};

/** Receive one file of a Vitest report. */
export type ReportedFile = (typeof TestReport.Type)["testResults"][number];

/** Receive one case of a Vitest report. */
type ReportedCase = ReportedFile["assertionResults"][number];

/** Receive a proof that names test cases. */
type CaseProof = Extract<
  Row["proof"],
  {
    /** Select test cases. */
    readonly kind: "case";
  }
>;

/** Receive the end of one Vitest run. */
export type Execution = {
  /** Supply the exit code, which also tells of errors outside of the cases. */
  readonly exitCode: number;

  /** List every case of the files that ran. */
  readonly cases: readonly ExecutedCase[];
};

/** Hold one record together with the model that its run used. */
export type ReadRecord = LiveRecord & Pick<ReturnType<typeof decodeRecord>, "model">;

/** Hold every conclusion about the matrix. */
export type Verdict = CheckedMatrix & {
  /** List every reason against the publication. */
  readonly findings: readonly MatrixFinding[];
};

/** Hold everything that the command prints. */
export type Summary = {
  /** Name the commit that the matrix describes. */
  readonly tested: string;

  /** Supply the exit code of Vitest. */
  readonly exitCode: number;

  /** List the rows in their order. */
  readonly rows: readonly Row[];

  /** List the records that were read. */
  readonly records: readonly ReadRecord[];

  /** Supply the conclusions. */
  readonly verdict: Verdict;
};

/**
 * Recognize a file whose change after the tested commit alters no result.
 * @param path Path of the file, relative to the repository.
 * @returns Whether the file may differ. A document that the study reads may not.
 */
export function mayChangeLater(path: string) {
  const isReport = path.startsWith("docs/") || laterFiles.includes(path);

  return isReport && !studySources.includes(path);
}

/** Supply the proof of a row if it names test cases. */
function caseProofOf({ proof }: Row) {
  return proof.kind === "case" ? [proof] : [];
}

/** List the proofs that name test cases, in the order of their rows. */
function caseProofsIn(rows: readonly Row[]) {
  return rows.flatMap(caseProofOf);
}

/** Name the test file of a proof. */
function fileOf({ file }: CaseProof) {
  return file;
}

/** List the test files of the proofs, each one once. */
function filesOf(proofs: readonly CaseProof[]) {
  return [...new Set(proofs.map(fileOf))];
}

/** List the titles of a proof. */
function titlesOf({ titles }: CaseProof) {
  return titles;
}

/**
 * Find the other files that the named ones would select too. Vitest looks for its file arguments
 * anywhere in a path, so `acceptance.test.ts` also selects `evaluation/acceptance.test.ts`.
 * @param files Files that the matrix names.
 * @param tracked Every path that Git tracks.
 * @returns The paths to exclude.
 */
export function findNamesakes(files: readonly string[], tracked: readonly string[]) {
  /** Recognize a path that the matrix does not name, but that contains a named one. */
  function isNamesake(path: string) {
    /** Recognize a named file whose argument selects this path. */
    function selectsPath(file: string) {
      return path.includes(file);
    }

    return !files.includes(path) && files.some(selectsPath);
  }

  return tracked.filter(isNamesake);
}

/** Keep Vitest from running one file. */
function excludeFile(path: string) {
  return `--exclude=${path}`;
}

/**
 * Escape a title for a regular expression. Each space also matches the separator of Vitest.
 * @param title Full title as the report of Vitest writes it.
 * @returns The source of an expression that matches the title in the report and in the pattern.
 */
function escapeTitle(title: string) {
  // Vitest joins suite and case with ` > ` for the pattern, but with a space in its report.
  return title.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&").replaceAll(" ", "(?: >)? ");
}

/**
 * Build a regular expression that matches these titles and nothing around them.
 * @param titles Full titles of the cases.
 * @returns The source of the expression.
 */
export function titlePattern(titles: readonly string[]) {
  return `^(?:${titles.map(escapeTitle).join("|")})$`;
}

/** Build the expression that matches every title of the proofs. */
function patternOf(proofs: readonly CaseProof[]) {
  return titlePattern(proofs.flatMap(titlesOf));
}

/**
 * Select the named files and cases, and let Vitest write its report to a path.
 * @param rows Rows of the matrix.
 * @param tracked Every path that Git tracks.
 * @param report Path of the JSON report.
 * @returns The arguments that follow `vitest run`.
 */
export function vitestArguments(rows: readonly Row[], tracked: readonly string[], report: string) {
  const proofs = caseProofsIn(rows);

  const files = filesOf(proofs);

  return [
    ...files,
    ...findNamesakes(files, tracked).map(excludeFile),
    // The report also lists the cases that the pattern skips, so a repeated title still counts twice.
    `--testNamePattern=${patternOf(proofs)}`,
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${report}`,
  ];
}

/** Recognize the state of a case that ran to its end. */
function hasRun(status: ReportedCase["status"]): status is "passed" | "failed" {
  return status === "passed" || status === "failed";
}

/**
 * Name the outcome of a case as the matrix compares it.
 * @param reported Case of a Vitest report.
 * @returns `passed` or `failed` for a case that ran to its end, and `skipped` for every other state.
 */
export function outcomeOf({ status }: Pick<ReportedCase, "status">): ExecutedCase["status"] {
  return hasRun(status) ? status : "skipped";
}

/**
 * List the cases of one file under its path in the repository.
 * @param root Real path of the repository, because Vitest reports real paths.
 * @param file File of a Vitest report.
 * @returns What the matrix compares of every case, in the order of the report.
 */
export function casesOf(root: string, { name, assertionResults }: ReportedFile) {
  const file = relative(root, name);

  /** Keep what the matrix compares. */
  function toExecuted(reported: ReportedCase): ExecutedCase {
    return {
      file,
      title: reported.fullName,
      status: outcomeOf(reported),
    };
  }

  return assertionResults.map(toExecuted);
}

/** Conclude that a matrix without findings can be published. */
function acceptVerdict(checked: CheckedMatrix): Verdict {
  return {
    ...checked,
    findings: [],
  };
}

/**
 * Compare the matrix with the results. The function supplies `requiredRows` itself, so no caller can
 * leave them out.
 * @param rows Rows of the matrix.
 * @param results Executed cases and found records.
 * @param tested Commit that every record must name.
 * @returns Every conclusion. A refusal still tells which rows no finding names.
 */
export function judgeMatrix(
  rows: readonly Row[],
  results: Omit<Results, "required">,
  tested: string,
): Verdict {
  const checked = checkMatrix(
    rows,
    {
      ...results,
      required: requiredRows,
    },
    tested,
  );

  return Result.isSuccess(checked) ? acceptVerdict(checked.success) : checked.failure;
}

/**
 * Tell whether the command has to end with an error.
 * @param summary Exit code of Vitest and the conclusions about the matrix.
 * @returns Whether Vitest ended with another exit code than 0 or the matrix has any finding.
 */
export function isRefused({ exitCode, verdict }: Pick<Summary, "exitCode" | "verdict">) {
  return exitCode !== 0 || verdict.findings.length > 0;
}

/** Explain one finding without its ID. */
function explainFinding(finding: MatrixFinding) {
  switch (finding.kind) {
    case "missing":
      return "the matrix has no row with this required ID";
    case "repeated":
      return "several rows have this ID";
    case "criterion":
      return "the criterion of the row is not the one with which its ID begins";
    case "controlled":
      return "the row must be controlled, because the matrix needs test cases under this ID";
    case "requirement":
      return `the row must be live, and its record must show "${finding.shows}"`;
    case "title":
      return `${finding.matches} cases instead of one have the title "${finding.title}"`;
    case "case":
      return `the case "${finding.title}" ${finding.status === "failed" ? "failed" : "did not run"}`;
    case "proofKind":
      return neededProofs[finding.run];
    case "record":
      return recordProblems[finding.reason];
    case "limit":
      return "the row does not state what its record leaves open";
  }
}

/** Describe one finding with its ID. */
function describeFinding(finding: MatrixFinding) {
  return `${finding.id}: ${explainFinding(finding)}`;
}

/** Describe one row without proof. */
function describeGap({ id, reason }: CheckedMatrix["gaps"][number]) {
  return `${id}: ${reason}`;
}

/** Find the record that proves a row. A row with test cases has none. */
function findRecord(proof: Row["proof"], records: readonly ReadRecord[]) {
  /** Recognize the record that the proof names. */
  function isNamed({ path }: ReadRecord) {
    return proof.kind === "record" && proof.path === path;
  }

  return records.find(isNamed);
}

/** Name a passed row, with the model of a live one and with everything that its proof leaves open. */
function describePassed({ id, proof, limit }: Row, records: readonly ReadRecord[]) {
  const record = findRecord(proof, records);

  const name = record ? `${id} (model ${record.model})` : id;

  return limit === null ? name : `${name}\n  Leaves open: ${limit}`;
}

/** Write one entry of a list. */
function listEntry(entry: string) {
  return `- ${entry}`;
}

/** List entries below a title that counts them. */
function section(title: string, entries: readonly string[]) {
  return ["", `${title}: ${entries.length}`, ...entries.map(listEntry)];
}

/** Say what the exit code of Vitest means for the lists below it. */
function describeExit(exitCode: number) {
  return exitCode === 0
    ? "Vitest ended with exit code 0"
    : `FAILED: Vitest ended with exit code ${exitCode}, although a case below can have passed`;
}

/**
 * Describe the result for a reader of the terminal or of the saved output.
 * @param summary Everything that the command found out.
 * @returns The lines to print: the tested commit, the end of Vitest, the passed rows, the gaps and
 * the findings.
 */
export function describeSummary({ tested, exitCode, rows, records, verdict }: Summary) {
  const passed = new Set(verdict.passed);

  /** Recognize a row whose proof holds. */
  function hasPassed({ id }: Row) {
    return passed.has(id);
  }

  /** Describe a passed row with its own record. */
  function describeRow(row: Row) {
    return describePassed(row, records);
  }

  return [
    `Final acceptance at ${tested}`,
    // A failed hook or an unhandled error leaves every case passed and shows only here.
    describeExit(exitCode),
    ...section("Passed", rows.filter(hasPassed).map(describeRow)),
    ...section("Gaps, not counted as passed", verdict.gaps.map(describeGap)),
    ...section("Findings", verdict.findings.map(describeFinding)),
  ].join("\n");
}
