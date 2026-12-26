import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { demo, browserCases, controlledBrowser } from "./runtime/browser-fixture.ts";
import type { BrowserOptions } from "./runtime/browser-fixture.ts";
import type { BrowserAdapter } from "./runtime/browser.ts";
import { judgeResult, type BrowserCheck } from "./core/browser.ts";
import { checkDefinition, isBrowserReady, unavailableTools } from "./local-browser.ts";
import { readHarness, startHarness, stepHarness } from "./harness.ts";
import type { Policy } from "./orchestration/preflight.ts";
import { createRegistry } from "./runtime/adapters.ts";
import { sha256 } from "./digest.ts";
import { readArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import {
  key,
  owner,
  candidate,
  passingCheck,
  failingCheck,
  twoStepCheck,
  type ToolOptions,
  plainName,
  openTools,
  callBrowser,
  browserPlan,
  browserHost,
  driveRun,
  storedImports,
  storedReport,
  importFacts,
  evaluateCheck,
  runScenario,
  type StopPoint,
  stopRun,
  nextHost,
  endLease,
  parseJson,
} from "./local-browser-fixture.ts";

/** Give a slow container and loopback servers enough time. */
const patient = {
  timeout: 60_000,
};

/** Vary one world. An omitted option keeps the plain behavior. */
type WorldOptions = ToolOptions & {
  /** Vary the controlled browser. */
  readonly browser?: BrowserOptions;
};

/** Open one controlled browser and both tools over a real loopback site. */
const openWorld = Effect.fn(function* openBrowserWorld(options: WorldOptions = {}) {
  const browser = yield* controlledBrowser({
    adapter: options.name ?? plainName,
    ...options.browser,
  });

  return yield* openTools(browser, options);
});

/** Receive everything that one case watches. */
type World = Effect.Success<ReturnType<typeof openWorld>>;

/** Stop the first host of a run over a controlled browser. */
const stopControlled = Effect.fn(function* stopOverControlled(
  point: StopPoint,
  check: BrowserCheck,
) {
  const browser = yield* controlledBrowser({
    adapter: plainName,
  });

  return yield* stopRun(browser, point, check);
});

/** Keep the events that changed something on a page. */
function effectsOf({ browser }: World) {
  return browser.events().filter(
    /** Keep the clicks and the filled fields. */
    function isEffect({ action }) {
      return action === "click" || action === "fill";
    },
  );
}

/** Count the pages that checks opened. */
function openedCount({ browser }: World) {
  return browser.events().filter(
    /** Keep the opened pages. */
    function isOpening({ action }) {
      return action === "open";
    },
  ).length;
}

/** Remember what a host claimed about one picture. */
type PictureClaim = {
  /** Remember the claimed SHA-256 digest. */
  readonly digest: string;

  /** Remember the claimed size in bytes. */
  readonly size: number;
};

/** Keep what a host claimed about each picture. */
function recordingCaptures() {
  const claims: PictureClaim[] = [];

  /** Note each claim and hand it on unchanged. */
  function wrap(adapter: BrowserAdapter): BrowserAdapter {
    return {
      ...adapter,

      /** Remember the digest and the size of the picture. */
      capture: function captureAndNote(target) {
        return Effect.tap(
          adapter.capture(target),
          /** Keep the digest and the size. */
          function note({ claim }) {
            claims.push({
              digest: claim.digest,
              size: claim.size,
            });

            return Effect.void;
          },
        );
      },
    };
  }

  return {
    claims,
    wrap,
  };
}

postgresSuite(
  "local browser tools: a stopped host",
  /** Stop a host at every step and let another one take over. */
  function registerCrashes(fixture) {
    test.each<StopPoint>([
      "serve",
      "identify",
      "open",
      "saved",
      "first action",
      "second action",
      "between imports",
      "settle",
    ])(
      "a host that stops at %s repeats no action and leaves an open result",
      patient,

      /** The next owner only cleans up and settles. */
      async function recoverAfterStop(point) {
        const scenario = Effect.gen(
          /** Stop the first host, then step before and after the end of its lease. */
          function* stopAndRecover() {
            const world = yield* stopControlled(point, twoStepCheck);

            const { host, observations } = yield* nextHost(world);

            const effects = effectsOf(world);

            const events = world.browser.events();

            const pending = yield* readHarness(host, key);

            yield* Effect.result(stepHarness(host, pending.ticket));

            const untouched = yield* readHarness(host, key);

            const eventsUnderLease = world.browser.events();

            yield* endLease;

            const finished = yield* driveRun(host);

            expect(untouched).toEqual(pending);
            expect(eventsUnderLease).toEqual(events);
            expect(parseJson(observations.at(-1) ?? "null")).toMatchObject({
              status: "inconclusive",
              reason: "uncertain",
              cleanup: "closed",
            });
            expect(effectsOf(world)).toEqual(effects);
            expect(world.browser.pages()).toEqual([world.browser.unrelated, world.browser.decoy]);
            expect(finished.status).toBe("failed");
          },
        );

        await runScenario(fixture, scenario);
      },
    );

    test.each([
      {
        name: "instance",
        identity: {
          instance: "instance-2",
        },
      },
      {
        name: "profile",
        identity: {
          profile: "profile-other",
        },
      },
    ])(
      "a browser with another $name closes nothing and leaves the page",
      patient,

      /** A page ID of another browser may name somebody else's page. */
      async function recoverOnOtherHost({ identity }) {
        const scenario = Effect.gen(
          /** Stop the first host and go on with another browser. */
          function* stopAndMove() {
            const world = yield* stopControlled("saved", passingCheck);

            const pages = world.browser.pages();

            const { host, observations } = yield* nextHost(world, identity);

            yield* endLease;

            yield* driveRun(host);

            expect(parseJson(observations.at(-1) ?? "null")).toMatchObject({
              status: "inconclusive",
              reason: "uncertain",
              cleanup: "left",
            });
            expect(world.browser.pages()).toEqual(pages);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "local browser tools: picture",
  /** Offer pictures that the reader refuses. */
  function registerPicture(fixture) {
    test.each([
      {
        name: "a picture over 5 MiB",
        fault: "oversizeCapture" as const,
        check: passingCheck,
        expected: {
          status: "inconclusive",
          reason: "refused",
        },
      },
      {
        name: "a claim outside of the capture root",
        fault: "foreignFile" as const,
        check: passingCheck,
        expected: {
          status: "inconclusive",
          reason: "refused",
        },
      },
      {
        name: "a failed assertion with a refused picture",
        fault: "oversizeCapture" as const,
        check: failingCheck,
        expected: {
          status: "failed",
        },
      },
    ])(
      "$name stores the report and no picture",
      patient,

      /** A refused picture only takes a pass away. */
      async function refusePicture({ fault, check, expected }) {
        const scenario = Effect.gen(
          /** Run one check whose picture is refused. */
          function* checkWithBadPicture() {
            const world = yield* openWorld();

            world.browser.faults[fault]({
              call: "capture",
              nth: 1,
              when: "before",
            });

            const result = yield* callBrowser(world, "check", check);

            const records = yield* storedImports;

            expect(result).toMatchObject({
              ...expected,
              capture: null,
            });
            expect(importFacts(records)).toEqual([
              {
                operationId: "OP-direct",
                kind: "report",
                type: "application/json",
                tool: "browser-check",
                producer: "controlled",
                host: "controlled-1",
              },
            ]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "local browser tools: parallel steps",
  /** Drive one run from two sides. */
  function registerParallel(fixture) {
    test(
      "two steps at once make one check, one page and one result",
      patient,

      /** The loser of the lease touches nothing. */
      async function stepTwice() {
        const scenario = Effect.gen(
          /** Start both drivers at once, then finish the run. */
          function* raceTwoDrivers() {
            const world = yield* openWorld();

            const { host } = browserHost(world.operations);

            yield* startHarness(host, browserPlan(passingCheck, "controlled"));

            yield* Effect.all([Effect.result(driveRun(host)), Effect.result(driveRun(host))], {
              concurrency: "unbounded",
            });

            const finished = yield* driveRun(host);

            const records = yield* storedImports;

            expect(finished.status).toBe("succeeded");
            expect(openedCount(world)).toBe(1);
            expect(records).toHaveLength(2);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "local browser tools: availability",
  /** Vary the browsers that a host offers. */
  function registerAvailability(fixture) {
    test(
      "a detached browser refuses the launch before any record and is named unavailable",
      patient,

      /** No other tool replaces the bound one. */
      async function refuseDetachedBrowser() {
        const scenario = Effect.gen(
          /** Launch while the browser is gone and look for traces. */
          function* launchWithoutBrowser() {
            const world = yield* openWorld();

            world.browser.faults.detach({
              call: "identify",
              nth: 1,
              when: "before",
            });

            const { host } = browserHost({
              ...world.operations,

              /** Ask the browser without opening anything. */
              available: function askBrowser() {
                return isBrowserReady(world.adapter);
              },
            });

            const outcome = yield* Effect.result(
              startHarness(host, browserPlan(passingCheck, "controlled")),
            );

            const sql = yield* SqlClient.SqlClient;

            const runs = yield* sql`select 1 from tessera_harness`;

            const unavailable: Policy["unavailable"] = yield* unavailableTools(
              new Map([["browser-check", world.adapter]]),
            );

            expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({
              reason: "Invalid",
            });
            expect(runs).toEqual([]);
            expect(unavailable).toEqual(new Set(["browser-check"]));
            expect(world.browser.events()).toEqual([]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );

    test(
      "a browser is ready only with an isolated profile, and asking opens nothing",
      patient,

      /** A shared profile would carry somebody's login into the check. */
      async function askReadiness() {
        const scenario = Effect.gen(
          /** Ask a browser with an isolated profile and one without. */
          function* compareBrowsers() {
            const isolated = yield* controlledBrowser();

            const shared = yield* controlledBrowser({
              capabilities: ["capture", "interact"],
            });

            const answers = [
              yield* isBrowserReady(isolated.adapter),
              yield* isBrowserReady(shared.adapter),
            ];

            expect(answers).toEqual([true, false]);
            expect(isolated.events()).toEqual([]);
            expect(shared.events()).toEqual([]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );

    test(
      "a headless registration stays unused while the stage names another",
      patient,

      /** Only the named implementation is called. */
      async function ignoreUnnamedRegistration() {
        const scenario = Effect.gen(
          /** Offer two browsers and name one of them. */
          function* registerTwoBrowsers() {
            const world = yield* openWorld();

            const headless = yield* openWorld({
              name: "headless",
            });

            const registry = Result.getOrThrow(
              createRegistry([world.registrations.check, headless.registrations.check]),
            );

            const { host } = browserHost({
              ...world.operations,
              registry,
            });

            yield* startHarness(host, browserPlan(passingCheck, "controlled"));

            const finished = yield* driveRun(host);

            expect(finished.status).toBe("succeeded");
            expect(openedCount(world)).toBe(1);
            expect(headless.browser.calls()).toEqual([]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );

    test.each(browserCases)(
      "the headless route decides $name like any other",
      patient,

      /** Every host shares one table of verdicts. */
      async function decideSharedCase({ check, prepare, expected }) {
        const scenario = Effect.gen(
          /** Run one shared case through the headless registration. */
          function* runSharedCase() {
            const world = yield* openWorld({
              name: "headless",
            });

            prepare(world.browser.faults);

            const result = yield* callBrowser(world, "check", check);

            expect(result).toEqual({
              ...expected,
              candidate,
              host: {
                adapter: "headless",
                build: "controlled-1",
              },
              report: {
                ownerId: owner.actorId,
                digest: expect.any(String),
              },
            });
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "local browser tools: privacy",
  /** Search everything that leaves the host. */
  function registerPrivacy(fixture) {
    test(
      "no report, observation, audit row or error holds an address, path, profile or cookie",
      patient,

      /** Everything that leaves the host is searched for its private facts. */
      async function keepHostPrivate() {
        const scenario = Effect.gen(
          /** Collect the report, the observations, the audit rows and an error. */
          function* collectPublicTexts() {
            const world = yield* openWorld();

            const { host, observations } = browserHost(world.operations);

            yield* startHarness(host, browserPlan(passingCheck, "controlled"));

            yield* driveRun(host);

            const refused = yield* Effect.result(callBrowser(world, "view", passingCheck));

            const [report] = yield* storedImports;

            const reference = {
              ownerId: owner.actorId,
              digest: report?.digest ?? "",
            };

            const sql = yield* SqlClient.SqlClient;

            // The text of a row covers every column, including the numbers that JSON cannot hold.
            const audit = yield* sql`select entry::text as entry from tessera_audit as entry`;

            const colleague = yield* Effect.result(
              readArtifact(
                {
                  ...owner,
                  actorId: "ACTOR-colleague",
                },
                reference,
              ),
            );

            const published = JSON.stringify([
              yield* storedReport(reference.digest),
              observations,
              audit,
              Result.isFailure(refused) ? String(refused.failure) : null,
            ]);

            expect(Result.isFailure(refused)).toBe(true);
            expect(published).not.toMatch(
              /127\.0\.0\.1|tessera-browser-|profile-checks|visit=|canary/u,
            );
            expect(Result.isFailure(colleague)).toBe(true);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "local browser tools: the whole way",
  /** Follow a check from the launch to the accepted report. */
  function registerWholeWay(fixture) {
    test.each([
      {
        name: "a passing check completes the run",
        check: passingCheck,
        verdict: "passed",
        run: "succeeded",
      },
      {
        name: "a failing assertion fails the run",
        check: failingCheck,
        verdict: "failed",
        run: "failed",
      },
    ])(
      "$name",
      patient,

      /** Drive a harness that has neither an agent stage nor an executor. */
      async function driveWholeRun({ check, verdict, run }) {
        const scenario = Effect.gen(
          /** Drive the run, then compare the result, both imports and the verdict. */
          function* runHarness() {
            const captures = recordingCaptures();

            const world = yield* openWorld({
              wrap: captures.wrap,
            });

            const { host, observations } = browserHost(world.operations);

            yield* startHarness(host, browserPlan(check, "controlled"));

            const finished = yield* driveRun(host);

            const records = yield* storedImports;

            const [report, capture] = records;

            const result = parseJson(observations[0] ?? "null");

            const reportBytes = yield* storedReport(report?.digest ?? "");

            const pictureBytes = yield* readArtifact(owner, {
              ownerId: owner.actorId,
              digest: capture?.digest ?? "",
            });

            const operationId = report?.operationId ?? "";

            const evaluation = evaluateCheck(check, verdict, records);

            const expectedResult = {
              status: verdict,
              assertions: [
                {
                  id: "pressed-once",
                  status: verdict,
                },
              ],
              candidate,
              host: {
                adapter: "controlled",
                build: "controlled-1",
              },
              gate: {
                refused: 0,
              },
              capture: {
                ownerId: owner.actorId,
                digest: captures.claims[0]?.digest,
                size: captures.claims[0]?.size,
              },
              cleanup: "closed",
            };

            expect(finished.status).toBe(run);
            expect(result).toEqual({
              ...expectedResult,
              report: {
                ownerId: owner.actorId,
                digest: report?.digest,
              },
            });
            expect(reportBytes).toEqual({
              ...expectedResult,
              definition: checkDefinition("browser-check", check),
            });
            expect(sha256(pictureBytes)).toBe(captures.claims[0]?.digest);
            expect(pictureBytes.byteLength).toBe(captures.claims[0]?.size);
            expect(importFacts(records)).toEqual([
              {
                operationId,
                kind: "report",
                type: "application/json",
                tool: "browser-check",
                producer: "controlled",
                host: "controlled-1",
              },
              {
                operationId: `${operationId}-capture`,
                kind: "attachment",
                type: "image/png",
                tool: "browser-check",
                producer: "controlled",
                host: "controlled-1",
              },
            ]);
            expect(evaluation.verdicts).toEqual([
              {
                criterion: "CRITERION-browser",
                status: verdict,
                samples: verdict === "passed" ? ["OBSERVATION-1"] : [],
                check: {
                  projectId: owner.projectId,
                  definition: checkDefinition("browser-check", check),
                  operations: [
                    {
                      ownerId: owner.actorId,
                      operationId,
                    },
                  ],
                },
              },
            ]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "local browser tools: permissions",
  /** Withhold one right at a time. */
  function registerPermissions(fixture) {
    test(
      "browser-view refuses a check with steps before any page opens",
      patient,

      /** Only the acting contract may carry steps. */
      async function refuseStepsInView() {
        const scenario = Effect.gen(
          /** Send a step to the contract that only looks. */
          function* viewWithSteps() {
            const world = yield* openWorld();

            const outcome = yield* Effect.result(callBrowser(world, "view", passingCheck));

            expect(Result.isFailure(outcome)).toBe(true);
            expect(world.browser.events()).toEqual([]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );

    test(
      "a host that grants browser.view alone cannot call browser-check",
      patient,

      /** The view capability never opens the acting tool. */
      async function denyActingTool() {
        const scenario = Effect.gen(
          /** Call both contracts with the right to look. */
          function* grantViewOnly() {
            const world = yield* openWorld();

            const viewing: World = {
              ...world,
              operations: {
                ...world.operations,

                /** Grant the capability to look and nothing else. */
                authorize: function grantView({ capability }) {
                  return Effect.succeed(capability === "browser.view");
                },
              },
            };

            const denied = yield* Effect.result(callBrowser(viewing, "check", passingCheck));

            const viewed = yield* callBrowser(viewing, "view", {
              ...passingCheck,
              steps: [],
              assertions: [
                {
                  id: "heading-there",
                  kind: "visible",
                  target: demo.marker,
                },
              ],
            });

            expect(Result.isFailure(denied)).toBe(true);
            expect(viewed).toMatchObject({
              status: "passed",
            });
            expect(openedCount(world)).toBe(1);
            expect(effectsOf(world)).toEqual([]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );

    test(
      "a right that ends during the check gives no result",
      patient,

      /** Authorization is asked again after the call. */
      async function loseRightDuringCheck() {
        const scenario = Effect.gen(
          /** Withdraw the right once the call was admitted. */
          function* revokeAfterFirstQuestion() {
            const world = yield* openWorld();

            let questions = 0;

            const revoking: World = {
              ...world,
              operations: {
                ...world.operations,

                /** Grant the first question only. */
                authorize: function grantOnce() {
                  questions += 1;

                  return Effect.succeed(questions === 1);
                },
              },
            };

            const outcome = yield* Effect.result(callBrowser(revoking, "check", passingCheck));

            expect(Result.isFailure(outcome)).toBe(true);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "local browser tools: candidate",
  /** Vary the candidate that the trusted host names. */
  function registerCandidate(fixture) {
    test(
      "a candidate that changes between the two readings is never accepted",
      patient,

      /** The second reading names another revision. */
      async function changeCandidate() {
        const scenario = Effect.gen(
          /** Run a check whose candidate changes under it. */
          function* readTwoCandidates() {
            let readings = 0;

            const world = yield* openWorld({
              candidate: Effect.sync(
                /** Name another revision from the second reading on. */
                function readChanging() {
                  readings += 1;

                  return readings === 1
                    ? candidate
                    : {
                        ...candidate,
                        revision: "c".repeat(40),
                      };
                },
              ),
            });

            const result = yield* callBrowser(world, "check", passingCheck);

            expect(result).toMatchObject({
              status: "inconclusive",
              reason: "candidate",
            });
            expect(judgeResult(JSON.stringify(result), candidate)).toBe("failed");
          },
        );

        await runScenario(fixture, scenario);
      },
    );

    test(
      "a report of another candidate is not accepted",
      patient,

      /** A passed result counts for its own candidate only. */
      async function judgeAnotherCandidate() {
        const scenario = Effect.gen(
          /** Run a check of a revision that nobody asked for. */
          function* checkOtherRevision() {
            const world = yield* openWorld({
              candidate: Effect.succeed({
                ...candidate,
                revision: "c".repeat(40),
              }),
            });

            const result = yield* callBrowser(world, "check", passingCheck);

            expect(result).toMatchObject({
              status: "passed",
            });
            expect(judgeResult(JSON.stringify(result), candidate)).toBe("failed");
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

/** Say whether a file is there. */
async function isThere(path: string) {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
}

/** Note where each picture lies and put a neighbour file beside it. */
function notingPictures() {
  const paths: string[] = [];

  /** Hand every claim on unchanged. */
  function wrap(adapter: BrowserAdapter): BrowserAdapter {
    return {
      ...adapter,

      /** Note the file of the claim. */
      capture: function captureAndLocate(target) {
        return Effect.tap(
          adapter.capture(target),
          /** Write the neighbour into the same capture root. */
          function placeNeighbour({ place, claim }) {
            paths.push(join(place.directory, claim.path), join(place.directory, "neighbour.png"));

            /** Write the neighbour. */
            function write() {
              return writeFile(join(place.directory, "neighbour.png"), "neighbour");
            }

            return Effect.promise(write);
          },
        );
      },
    };
  }

  return {
    paths,
    wrap,
  };
}

postgresSuite(
  "local browser tools: the picture file",
  /** Check what stays in the capture root after a check. */
  function registerPictureFile(fixture) {
    test.each([
      {
        name: "a stored picture is removed",
        oversize: false,
        remaining: [false, true],
      },
      {
        name: "a refused picture stays",
        oversize: true,
        remaining: [true, true],
      },
    ])(
      "$name",
      patient,

      /** Only the own stored file is removed. */
      async function removeStoredPicture({ oversize, remaining }) {
        const scenario = Effect.gen(
          /** Run one check and look at the picture and its neighbour. */
          function* checkAndLook() {
            const pictures = notingPictures();

            const world = yield* openWorld({
              wrap: pictures.wrap,
            });

            if (oversize) {
              world.browser.faults.oversizeCapture({
                call: "capture",
                nth: 1,
                when: "before",
              });
            }

            yield* callBrowser(world, "check", passingCheck);

            /** Look for both files before the capture root is removed. */
            function look() {
              return Promise.all(pictures.paths.map(isThere));
            }

            const found = yield* Effect.promise(look);

            expect(found).toEqual(remaining);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);
