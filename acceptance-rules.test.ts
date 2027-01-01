/**
 * Rules of the host program that need no agent: tables over its exported predicates, and
 * configurations that it refuses before anything starts. The tables run without a database.
 */
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { acceptRoute, type Installation } from "./acceptance.ts";
import { expectNothingDelivered, expectStopped, toolsOf } from "./acceptance-checks-fixture.ts";
import { mayRepeatHarness, requireOutput } from "./acceptance-execution.ts";
import { layout, openAcceptance, type Site } from "./acceptance-fixture.ts";
import {
  observeSteps,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  storedTexts,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { excludesBranch, mayRepeatGuided } from "./acceptance-work.ts";
import { Blocked } from "./core/guided.ts";
import { HarnessBlocked } from "./core/harness.ts";
import { agentContract } from "./runtime/adapters.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

/** Describe one failed step of a guided run and whether the program may take it again. */
type GuidedStep = {
  /** Complete the title of the case. */
  readonly name: string;

  /** Name the phase in which the step was taken. */
  readonly phase: Parameters<typeof mayRepeatGuided>[0];

  /** Supply the failure of the step. */
  readonly error: unknown;

  /** Say whether the step may be repeated. */
  readonly repeats: boolean;
};

const unclearRun = new Blocked({
  reason: "Uncertain",
});

/** List the failed steps of a guided run. */
const guidedSteps: readonly GuidedStep[] = [
  {
    name: "an unclear observation",
    phase: "observe",
    error: unclearRun,
    repeats: true,
  },
  {
    name: "an unclear observation while the session drains",
    phase: "draining",
    error: unclearRun,
    repeats: true,
  },
  {
    name: "a denied observation",
    phase: "observe",
    error: new Blocked({
      reason: "Denied",
    }),
    repeats: false,
  },
  {
    name: "a lost reply of an observation",
    phase: "observe",
    error: Error("The reply is lost"),
    repeats: false,
  },
  {
    name: "an unclear dispatch",
    phase: "send",
    error: unclearRun,
    repeats: false,
  },
  {
    name: "an unclear step of a finished run",
    phase: "succeeded",
    error: unclearRun,
    repeats: false,
  },
];

/** Describe one failed step of a harness and whether the program may take it again. */
type HarnessStep = Omit<GuidedStep, "phase"> & {
  /** Name the phase in which the step was taken, or nothing after the last step. */
  readonly phase: Parameters<typeof mayRepeatHarness>[0];
};

const unclearHarness = new HarnessBlocked({
  reason: "Uncertain",
});

/** List the failed steps of a harness. */
const harnessSteps: readonly HarnessStep[] = [
  {
    name: "an unclear observation",
    phase: "observe",
    error: unclearHarness,
    repeats: true,
  },
  {
    name: "an unclear observation while the session drains",
    phase: "draining",
    error: unclearHarness,
    repeats: true,
  },
  {
    name: "a denied observation",
    phase: "observe",
    error: new HarnessBlocked({
      reason: "Denied",
    }),
    repeats: false,
  },
  {
    name: "a lost reply of an observation",
    phase: "observe",
    error: Error("The reply is lost"),
    repeats: false,
  },
  {
    name: "an unclear dispatch",
    phase: "send",
    error: unclearHarness,
    repeats: false,
  },
  {
    name: "an unclear step of a finished harness",
    phase: undefined,
    error: unclearHarness,
    repeats: false,
  },
];

/** Require the expected answer of a predicate. */
function expectAnswer(answer: boolean, expected: boolean) {
  expect(answer).toBe(expected);
}

/** Ask the predicate about a step of a guided run and judge its answer. */
function judgeGuidedStep({ phase, error, repeats }: GuidedStep) {
  expectAnswer(mayRepeatGuided(phase, error), repeats);
}

/** Ask the predicate about a step of a harness and judge its answer. */
function judgeHarnessStep({ phase, error, repeats }: HarnessStep) {
  expectAnswer(mayRepeatHarness(phase, error), repeats);
}

/** List the harnesses that leave no output, and the reason of the stop for each. */
const unfinishedHarnesses = [
  {
    result: {
      _tag: "StillActive",
    },
    reason: "StillActive",
  },
  {
    result: {
      _tag: "Ended",
    },
    reason: "RunEnded",
  },
] as const;

/** Ask for the output that the harness lacks and judge the stop at the step that needs it. */
function judgeUnfinishedHarness({ result, reason }: (typeof unfinishedHarnesses)[number]) {
  const stopped = Effect.runSync(Effect.flip(requireOutput(result, "study", "RunEnded")));

  expectStopped(stopped, "study", reason);
}

/** List pairs of a new branch and an existing one. */
const branchPairs = [
  {
    source: "a",
    existing: "a",
    excluded: true,
  },
  {
    source: "a/b",
    existing: "a",
    excluded: true,
  },
  {
    source: "a",
    existing: "a/b",
    excluded: true,
  },
  {
    source: "a-b",
    existing: "a",
    excluded: false,
  },
  {
    source: "b",
    existing: "a",
    excluded: false,
  },
];

/** Ask the predicate about one pair of branches and judge its answer. */
function judgeBranchPair({ source, existing, excluded }: (typeof branchPairs)[number]) {
  expectAnswer(excludesBranch(source, existing), excluded);
}

describe("Rules of the final route", () => {
  test.each(guidedSteps)("only an observing run is repeated: $name", judgeGuidedStep);

  test.each(harnessSteps)("only an observing harness is repeated: $name", judgeHarnessStep);

  test.each(unfinishedHarnesses)(
    "a harness without an output stops its step with $reason",
    judgeUnfinishedHarness,
  );

  test.each(branchPairs)(
    "the branch $source beside $existing is excluded: $excluded",
    judgeBranchPair,
  );
});

/** Supply an installation that the route has to refuse. */
type Misconfiguring = (world: World) => Installation;

/** Let the operator review the own change. */
const reviewedByOperator: Misconfiguring = ({ installation }) => ({
  ...installation,
  accounts: {
    ...installation.accounts,
    reviewerId: installation.accounts.operatorId,
  },
});

/** Let the operator approve the own delivery. */
const approvedByOperator: Misconfiguring = ({ installation }) => ({
  ...installation,
  accounts: {
    ...installation.accounts,
    approverId: installation.accounts.operatorId,
  },
});

/** Give the guided host the tools of the harness, with the contract of one check. */
const withOperations: Misconfiguring = ({ installation }) => ({
  ...installation,
  guided: {
    ...installation.guided,
    operations: {
      ...toolsOf(installation),
      contract: {
        id: "acceptance-testing",
        version: agentContract.version,
      },
    },
  },
});

/** Name each setting of the hosts and accounts that the route refuses. */
const refusedSettings = [
  {
    name: "the operator as reviewer",
    misconfigure: reviewedByOperator,
  },
  {
    name: "the operator as approver",
    misconfigure: approvedByOperator,
  },
  {
    name: "a guided host with operations",
    misconfigure: withOperations,
  },
];

/** Name each existing branch beside which Git refuses the source branch. */
const takenBranches = [
  {
    name: "is the source",
    existing: "taken",
    source: "taken",
  },
  {
    name: "lies below the source",
    existing: "taken/below",
    source: "taken",
  },
];

/** Describe the names of the two branches of a delivery. */
type BranchNames = {
  /** Complete the title of the case. */
  readonly name: string;

  /** Name the branch that the program creates. */
  readonly source: string;

  /** Name the branch that the delivery moves. */
  readonly target: string;
};

/**
 * List the names that the delivery plan refuses. It accepts 1 to 128 lowercase letters, digits,
 * underscores and hyphens without leading punctuation, and it refuses equal names. No branch of the
 * project excludes any of these sources, so only the rules of the names can stop the route.
 */
const refusedNames: readonly BranchNames[] = [
  {
    name: "a source that reads as an option of Git",
    source: "-f",
    target: layout.target,
  },
  {
    name: "a source with two dots",
    source: "a..b",
    target: layout.target,
  },
  {
    name: "a source with a slash",
    source: "feature/one",
    target: layout.target,
  },
  {
    name: "a source with a capital letter",
    source: "Feature",
    target: layout.target,
  },
  {
    name: "a target with a slash",
    source: layout.source,
    target: "feature/one",
  },
  {
    name: "the same new name for source and target",
    source: "same",
    target: "same",
  },
];

/** Require a stop at the plan before anything was stored, kept, asked or delivered. */
const expectNothingStarted = Effect.fn(function* (
  stopped: unknown,
  { kept, site }: World,
  { taken, reviewed, asked }: ReturnType<typeof observeSteps>,
) {
  expectStopped(stopped, "plan", "Misconfigured");

  expect(yield* storedTexts()).toEqual([]);

  expect(kept()).toEqual([]);

  expect(taken).toEqual([]);

  expect(reviewed).toEqual([]);

  expect(asked).toEqual([]);

  expectNothingDelivered(site);
});

/** Give the route a setting that it refuses. */
const refusedSetting = Effect.fn(function* (misconfigure: Misconfiguring) {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(misconfigure(world), observed.steps));

  yield* expectNothingStarted(stopped, world, observed);
});

/** Give the route branch names that its delivery would refuse at the end. */
const refusedBranchNames = Effect.fn(function* ({ source, target }: BranchNames) {
  const world = yield* openAcceptance("terminal");

  const installation: Installation = {
    ...world.installation,
    source,
    target,
  };

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(installation, observed.steps));

  yield* expectNothingStarted(stopped, world, observed);
});

/** Require that a branch of the project still names the first commit. */
function expectBranchKept({ git, base }: Site, branch: string) {
  expect(git("rev-parse", `refs/heads/${branch}`)).toBe(base);
}

/** Ask for a source branch that the project cannot have beside an existing one. */
const takenSource = Effect.fn(function* ({ existing, source }: (typeof takenBranches)[number]) {
  const world = yield* openAcceptance("terminal");

  world.site.git("branch", existing, "main");

  const installation: Installation = {
    ...world.installation,
    source,
  };

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(installation, observed.steps));

  yield* expectNothingStarted(stopped, world, observed);

  expectBranchKept(world.site, existing);
});

postgresSuite("Rules of the final route", (fixture) => {
  const run = scenarioRunner(fixture);

  test.for(refusedSettings)(
    "a route with $name stops before it begins",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ misconfigure }, { signal }) => run(refusedSetting(misconfigure), signal),
  );

  test.for(takenBranches)(
    "a route stops before it begins if an existing branch $name",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    (branch, { signal }) => run(takenSource(branch), signal),
  );

  test.for(refusedNames)(
    "a route stops before it begins with $name",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    (names, { signal }) => run(refusedBranchNames(names), signal),
  );
});
