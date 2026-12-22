import { expect, test } from "vitest";
import { runChecks } from "./parallel-check.ts";

/** Compare the complete ordered set of check names. */
function expectGroups(actual: readonly string[], expected: readonly string[]) {
  expect(actual).toEqual(expected);
}

test(
  "all check groups start together, settle fully and retain every failed group",
  /** Hold the first group open while a sibling fails and the others finish. */
  async function observeChecks() {
    const release = Promise.withResolvers<number>();
    const started: string[] = [];

    /** Exercise both an exit code and a failure to start. */
    async function run(args: readonly string[]) {
      const command = args.join(" ");

      started.push(command);

      if (command === "tasks check") {
        return release.promise;
      }

      if (command === "lint") {
        throw Error("failed to start");
      }

      return 0;
    }

    const result = runChecks(run);

    expectGroups(started, ["runtime", "tasks check", "lint", "typecheck", "test --maxWorkers=4"]);

    release.resolve(7);

    expectGroups(await result, ["tasks check", "lint"]);
  },
);
