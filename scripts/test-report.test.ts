import { expect, it } from "vitest";
import {
  accountTests,
  describeAccount,
  gatedTests,
  isComplete,
  type TestAccount,
  type TestReport,
} from "./test-report.ts";

/** A report in the shape the accounting script decodes. */
type Report = typeof TestReport.Type;

/** One file of that report. */
type TestFile = Report["testResults"][number];

/** One test of that file. */
type TestCase = TestFile["assertionResults"][number];

const [gatedName = ""] = gatedTests.keys();

const passedOnPostgres = testCase("stores a run", "passed", true);

const passedLocally = testCase("parses a run", "passed");

const emptyReport: Report = {
  testResults: [],
};

/** Build one test result with an optional database record. */
function testCase(fullName: string, status: TestCase["status"], postgres?: boolean): TestCase {
  return {
    fullName,
    status,
    meta: databaseRecord(postgres),
  };
}

/** Leave the record out entirely when the fixture never reported a database. */
function databaseRecord(postgres?: boolean) {
  if (postgres === undefined) {
    return {};
  }

  return {
    postgres,
  };
}

/** Build a report containing one file with the supplied tests. */
function reportOf(tests: readonly TestCase[], status: TestFile["status"] = "passed"): Report {
  return {
    testResults: [
      {
        name: "/repo/example.test.ts",
        status,
        assertionResults: tests,
      },
    ],
  };
}

/** Compare the complete account so an unexpected gap cannot go unnoticed. */
function expectAccount(observed: TestAccount, expected: TestAccount) {
  expect(observed).toEqual(expected);
}

/** Accept or reject the run as a whole. */
function expectCompletion(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Require the published text to contain the named fact. */
function expectDescription(observed: string, expected: string) {
  expect(observed).toContain(expected);
}

it(
  "accepts PostgreSQL results with only platform tests skipped",
  /** Known platform gates stay visible without failing the run. */
  function acceptGatedSkip() {
    const report = reportOf([passedOnPostgres, passedLocally, testCase(gatedName, "skipped")]);

    const account = accountTests(report);

    expectAccount(account, {
      passed: 2,
      failed: 0,
      postgres: 1,
      failedFiles: [],
      gated: [gatedName],
      unexplained: [],
    });

    expectCompletion(isComplete(account), true);
  },
);

it.each(["skipped", "pending", "todo"] as const)(
  "rejects a %s test without an accepted reason",
  /** A new skip needs an explicit entry before CI accepts it. */
  function rejectUnexplainedSkip(status) {
    const report = reportOf([passedOnPostgres, testCase("restores a run", status)]);

    const account = accountTests(report);

    expectAccount(account, {
      passed: 1,
      failed: 0,
      postgres: 1,
      failedFiles: [],
      gated: [],
      unexplained: ["restores a run"],
    });

    expectCompletion(isComplete(account), false);
  },
);

it(
  "accepts skipped Bun tests only from Node.js",
  /** The Bun job is the only one that can run them, so it must not lose them silently. */
  function requireBunTestsOnBun() {
    const report = reportOf([
      passedOnPostgres,
      testCase(
        "refuse to use the environment when api/cli.ts may have read hostile settings",
        "skipped",
      ),
    ]);

    expectCompletion(isComplete(accountTests(report)), process.versions.bun === undefined);
  },
);

it.each([
  ["no test used PostgreSQL", reportOf([passedLocally])],
  ["a test failed", reportOf([passedOnPostgres, testCase("breaks", "failed")], "failed")],
  ["a file failed before its first test", reportOf([passedOnPostgres], "failed")],
  ["the report is empty", emptyReport],
])(
  "rejects a run when %s",
  /** Each condition alone makes the run incomplete. */
  function rejectIncompleteRun(_reason, report) {
    expectCompletion(isComplete(accountTests(report)), false);
  },
);

it(
  "does not count a failed test as PostgreSQL coverage",
  /** Opening a database proves nothing when the test itself fails. */
  function ignoreFailedDatabaseTest() {
    const report = reportOf([testCase("stores a run", "failed", true)], "failed");

    expectAccount(accountTests(report), {
      passed: 0,
      failed: 1,
      postgres: 0,
      failedFiles: ["/repo/example.test.ts"],
      gated: [],
      unexplained: [],
    });
  },
);

it(
  "names the revision, counts and missing prerequisites",
  /** A reader can explain every skip from the summary alone. */
  function describeSkips() {
    const report = reportOf([
      passedOnPostgres,
      testCase(gatedName, "skipped"),
      testCase("restores a run", "skipped"),
    ]);

    const description = describeAccount(accountTests(report), "abc123");

    expectDescription(description, "## Tests at abc123");

    expectDescription(description, "| 1 | 1 | 0 | 2 |");

    expectDescription(description, `- ${gatedName}. Requires ${gatedTests.get(gatedName)}.`);

    expectDescription(description, "### Skipped without an accepted reason\n\n- restores a run");
  },
);
