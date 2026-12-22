import { appendFileSync, readFileSync } from "node:fs";
import { Schema as S } from "effect";
import { accountTests, describeAccount, isComplete, TestReport } from "./test-report.ts";

/** Reject a report that Vitest did not finish writing. */
const decodeReport = S.decodeUnknownSync(S.fromJsonString(TestReport));

/** Reject a missing or empty argument, since neither has a safe default. */
function required(argument: string | undefined) {
  if (!argument) {
    throw Error("Expected a Vitest JSON report path and the tested revision");
  }

  return argument;
}

/** Read the report path and revision supplied by the workflow. */
function readArguments() {
  const [path, revision] = process.argv.slice(2);

  return {
    path: required(path),
    revision: required(revision),
  };
}

/** Keep the counts in the job log and, on GitHub, in the run summary. */
function publish(description: string) {
  console.log(description);

  const summary = process.env.GITHUB_STEP_SUMMARY;

  if (summary) {
    appendFileSync(summary, description);
  }
}

/** Publish the counts before failing, so an incomplete run still shows what is missing. */
function main() {
  const { path, revision } = readArguments();

  const account = accountTests(decodeReport(readFileSync(path, "utf8")));

  publish(describeAccount(account, revision));

  if (!isComplete(account)) {
    process.exitCode = 1;
  }
}

main();
