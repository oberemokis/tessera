import { Schema as S } from "effect";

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
    "Orca client handoff import OpenCode and Orca outputs and read each from the other client",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "restricted OpenCode start refuse the same host changes from Orca",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "work of an Orca worker keep a failed worker_done waiting while the process lives",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "work of an Orca worker release a clean success once",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "work of an Orca worker attach from a terminal without a second worker",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "inputs of both clients import the file of the terminal's directory and not that of the server's root",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "inputs of both clients give the model the imported bytes in order whichever client starts",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "inputs of both clients leave a dropped path as text and open nothing there",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "inputs of both clients refuse a file attached in the plugin and start nothing",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "inputs of both clients show another client the submission of the first files after the source changed",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Final route acceptance the route delivers one commit when an Orca terminal approves the plugin's run",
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
  [
    "pending decisions of both clients answer in the terminal what the plugin showed",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients answer in the plugin what the terminal showed",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients take a further prompt that names an option for no answer",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients let a command run once and approve nothing in Tessera",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients run no command after a rejection and approve nothing in Tessera",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients answer a worker of Orca once",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients offer nothing for a stopped worker",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients keep the question while the host is away",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "pending decisions of both clients take an escalation of a worker and the reply to it for no approval",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "block the delivery of a checkout that an Orca terminal edited",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "deliver a checkout that an Orca terminal only read",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "lost pane of an Orca worker keep the lease after a replaced pane until the end of the worker is proven",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "lost pane of an Orca worker accept the report of a worker that keeps its pane",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "schedule of Orca beside Tessera leave the records of Tessera as they are while a schedule skips and starts",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a passing check like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a failing assertion like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a missing marker like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a lost target like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a replaced page like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a switched active page like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a moved top page like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a lost answer like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a foreign cookie like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca decides a detached host like any other",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca browser tools: the whole way a pass on Orca completes the run",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca browser tools: the whole way a failure on Orca fails the run",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca keeps the check on its site after a link to another origin",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca keeps the check on its site after a redirect to another origin",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca keeps the check on its site after a download",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca keeps the cookie of another isolated profile away from the check",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca browser tools: a stopped client a client of Orca that stops after the first action repeats nothing and cleans up",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Orca browser tools: availability an absent Orca refuses the launch before any record and is named unavailable",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable",
  ],
  [
    "Desktop decides a passing check like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a failing assertion like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a missing marker like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a lost target like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a replaced page like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a switched active page like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a moved top page like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a lost answer like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a foreign cookie like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop decides a detached host like any other",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop gives no pass when the decoy comes forward before the picture",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop gives no pass when the decoy comes forward during the picture",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop gives no pass when another session is shown before the picture",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop gives no pass when another session is shown during the picture",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop browser tools: the whole way Desktop pass completes the run",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop browser tools: the whole way Desktop failure fails the run",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop keeps the check on its site after a link to another origin",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop keeps the check on its site after a redirect to another origin",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop keeps the check on its site after a download",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop keeps the cookie of another desktop profile away from the check",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop browser tools: a stopped client Desktop client that stops after the first action repeats nothing and cleans up",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "Desktop browser tools: availability Desktop that has ended refuses the launch before any record and is named unavailable",
    "TESSERA_TEST_DESKTOP with the path of an installed OpenCode Desktop",
  ],
  [
    "standalone run run the task on the installed Claude Code",
    "TESSERA_TEST_CLAUDE with the path of an installed and logged-in Claude Code",
  ],
  [
    "standalone run cancel the installed Claude Code",
    "TESSERA_TEST_CLAUDE with the path of an installed and logged-in Claude Code",
  ],
  [
    "composable harnesses pass one gate behind OpenCode and the installed Claude Code",
    "TESSERA_TEST_CLAUDE with the path of an installed and logged-in Claude Code",
  ],
  [
    "composable harnesses fail one gate behind OpenCode and the installed Claude Code",
    "TESSERA_TEST_CLAUDE with the path of an installed and logged-in Claude Code",
  ],
  [
    "Orca client handoff switch clients during a Claude session (managed tree)",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable and TESSERA_TEST_CLAUDE with the path of an installed and logged-in Claude Code",
  ],
  [
    "Orca client handoff switch clients during a Claude session (external tree)",
    "TESSERA_TEST_ORCA with the path of an installed Orca executable and TESSERA_TEST_CLAUDE with the path of an installed and logged-in Claude Code",
  ],
  [
    "lean-ctx exposes the pinned catalog and a foreground checkout shell",
    "TESSERA_TEST_LEAN_CTX=1 and lean-ctx 3.12.25 installed at ~/.local/bin/lean-ctx",
  ],
  [
    "lean-ctx rebuilds reads, symbols and caller indexes on one connection",
    "TESSERA_TEST_LEAN_CTX=1 and lean-ctx 3.12.25 installed at ~/.local/bin/lean-ctx",
  ],
  [
    "lean-ctx excludes private bytes from every research surface",
    "TESSERA_TEST_LEAN_CTX=1 and lean-ctx 3.12.25 installed at ~/.local/bin/lean-ctx",
  ],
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
