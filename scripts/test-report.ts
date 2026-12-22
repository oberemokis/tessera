import { Schema as S } from "effect";

/** Launches that only Bun can get wrong, as the refusal tests name them. */
const refusedLaunches = [
  "api/cli.ts may have read hostile settings",
  "api/orca.ts may have read hostile settings",
  "api/mcp.ts may have read hostile settings",
  "api/opencode-host.ts may have read hostile settings",
  "api/install.ts may have read hostile settings",
  "the Bun settings are not named",
  "the TypeScript settings are not named",
  "a named file does not exist",
];

/** Pair the title of a refusal test with its prerequisite. */
function bunTest(launch: string): readonly [string, string] {
  return [`refuse to use the environment when ${launch}`, "Bun as the runtime"];
}

/** Accept these skips only from Node.js. On Bun they are the tests that must run. */
function bunTests() {
  return process.versions.bun === undefined ? refusedLaunches.map(bunTest) : [];
}

/** Accept only these skips in CI, each with the prerequisite that a Linux job lacks. */
export const gatedTests: ReadonlyMap<string, string> = new Map([
  [
    "Orca client handoff switch clients at approval and during a single dispatch (managed tree)",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca client handoff switch clients at approval and during a single dispatch (external tree)",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "checks a denied mount write before listing the real container workspace",
    "TESSERA_TEST_CONTAINER=1 with a local node:24-alpine image",
  ],
  ["checks a denied sandbox write before host execution", "TESSERA_TEST_SANDBOX=1 on macOS"],
  ["a Windows pipe in service admits only its owner and no second listener", "Windows"],
  [
    "a network logon of the Windows pipe owner is denied",
    "TESSERA_TEST_OWNER_PASSWORD for a disposable Windows account running the tests",
  ],
  ...bunTests(),
]);

/** Read the fields that show whether a test ran and which database it used. */
const TestCase = S.Struct({
  /** Suite and test titles joined by spaces. */
  fullName: S.String,

  /** Final state assigned by Vitest. */
  status: S.Literals(["passed", "failed", "skipped", "pending", "todo"]),

  /** Facts recorded by fixtures while the test was running. */
  meta: S.Struct({
    /** The PostgreSQL fixture opened a fresh database for this test. */
    postgres: S.optional(S.Boolean),
  }),
});

/** One decoded test with its final state and fixture record. */
type TestCase = typeof TestCase.Type;

/** Read the outcome of one test file, including files that failed before registering tests. */
const TestFile = S.Struct({
  /** Absolute path of the test file. */
  name: S.String,

  /** A failed import or suite hook marks the file as failed without failing a test. */
  status: S.Literals(["passed", "failed"]),

  /** Every test registered by the file. */
  assertionResults: S.Array(TestCase),
});

/** One decoded test file with its own outcome and tests. */
type TestFile = typeof TestFile.Type;

/** Decode the part of a Vitest JSON report needed to account for every test. */
export const TestReport = S.Struct({
  /** Results grouped by test file. */
  testResults: S.Array(TestFile),
});

/** Count what ran and name every gap that a green exit status could hide. */
export type TestAccount = {
  /** Tests that finished successfully. */
  readonly passed: number;

  /** Tests that reached a failed assertion or error. */
  readonly failed: number;

  /** Passed tests that used a fresh PostgreSQL database. */
  readonly postgres: number;

  /** Files that failed, including failures before their first test. */
  readonly failedFiles: readonly string[];

  /** Skipped tests with a known platform prerequisite. */
  readonly gated: readonly string[];

  /** Tests that did not run and have no accepted reason. */
  readonly unexplained: readonly string[];
};

/** Expose the tests registered by one file. */
function fileTests(file: TestFile) {
  return file.assertionResults;
}

/** Recognize a file failure even when none of its tests ran. */
function hasFailed(file: TestFile) {
  return file.status === "failed";
}

/** Identify a file by its reported path. */
function fileName(file: TestFile) {
  return file.name;
}

/** Recognize a successful test. */
function isPassed(test: TestCase) {
  return test.status === "passed";
}

/** Recognize a failed test. */
function isFailed(test: TestCase) {
  return test.status === "failed";
}

/** Treat skipped, pending and todo tests alike: none of them ran. */
function didNotRun(test: TestCase) {
  return !isPassed(test) && !isFailed(test);
}

/** Require both a successful result and the fixture's own database record. */
function passedOnPostgres(test: TestCase) {
  return isPassed(test) && test.meta.postgres === true;
}

/** Identify a test by its complete title. */
function testName(test: TestCase) {
  return test.fullName;
}

/** Recognize an accepted platform gate by the exact test title. */
function isGated(name: string) {
  return gatedTests.has(name);
}

/** Recognize a test that should have run on this machine. */
function isUnexplained(name: string) {
  return !isGated(name);
}

/** Collect the tests of every file in report order. */
function reportedTests(report: typeof TestReport.Type) {
  return report.testResults.flatMap(fileTests);
}

/** Name every test that did not run, whatever the reason. */
function skippedNames(tests: readonly TestCase[]) {
  return tests.filter(didNotRun).map(testName);
}

/** Separate executed tests from accepted and unexplained skips. */
export function accountTests(report: typeof TestReport.Type): TestAccount {
  const tests = reportedTests(report);

  const skipped = skippedNames(tests);

  return {
    passed: tests.filter(isPassed).length,
    failed: tests.filter(isFailed).length,
    postgres: tests.filter(passedOnPostgres).length,
    failedFiles: report.testResults.filter(hasFailed).map(fileName),
    gated: skipped.filter(isGated),
    unexplained: skipped.filter(isUnexplained),
  };
}

/** Accept a run only when every ungated test passed and PostgreSQL was used. */
export function isComplete(account: TestAccount) {
  return (
    account.failed === 0 &&
    account.failedFiles.length === 0 &&
    account.unexplained.length === 0 &&
    account.postgres > 0
  );
}

/** Show the missing prerequisite beside each gated test. */
function gatedLine(name: string) {
  return `- ${name}. Requires ${gatedTests.get(name)}.`;
}

/** List a file or test by name. */
function nameLine(name: string) {
  return `- ${name}`;
}

/** Omit the heading when the section has no entries. */
function section(title: string, lines: readonly string[]) {
  return lines.length === 0 ? [] : ["", `### ${title}`, "", ...lines];
}

/** Describe the checked revision in Markdown for the job log and summary. */
export function describeAccount(account: TestAccount, revision: string) {
  const skipped = account.gated.length + account.unexplained.length;

  return [
    `## Tests at ${revision}`,
    "",
    "| Passed | Passed on PostgreSQL | Failed | Skipped |",
    "| --- | --- | --- | --- |",
    `| ${account.passed} | ${account.postgres} | ${account.failed} | ${skipped} |`,
    ...section("Failed files", account.failedFiles.map(nameLine)),
    ...section("Skipped without an accepted reason", account.unexplained.map(nameLine)),
    ...section("Skipped platform tests", account.gated.map(gatedLine)),
    "",
  ].join("\n");
}
