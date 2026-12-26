import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Result, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { orca, temporary } from "./api/orca-fixture.ts";
import { sha256 } from "./digest.ts";
import { startHarness } from "./harness.ts";
import {
  browserHost,
  browserPlan,
  candidate,
  driveRun,
  endLease,
  evaluateCheck,
  failingCheck,
  nextHost,
  openTools,
  owner,
  parseJson,
  passingCheck,
  runScenario,
  stopRun,
  storedImports,
  storedReport,
  twoStepCheck,
} from "./local-browser-fixture.ts";
import { checkDefinition, isBrowserReady, unavailableTools } from "./local-browser.ts";
import { browserCases, demo, demoSite } from "./runtime/browser-fixture.ts";
import { openGate } from "./runtime/browser-gate.ts";
import { runCheck, type BrowserAdapter, type PageTarget } from "./runtime/browser.ts";
import { orcaBrowser } from "./runtime/orca-browser.ts";
import { readSnapshot } from "./runtime/orca-snapshot.ts";
import { orcaCommand, type OrcaAnswer, type OrcaCommand } from "./runtime/orca-work.ts";
import {
  cookieCheck,
  demoTraces,
  faultyBrowser,
  filesIn,
  leavingCases,
  leavingCheck,
  openCanary,
  shownBy,
  untouchedDemo,
} from "./runtime/real-browser-fixture.ts";
import { readArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { fixtureGit } from "./workspace/git-fixture.ts";

/** Run a case only against a real Orca, which the variable names. */
const live = Boolean(process.env.TESSERA_TEST_ORCA);

/** Give a real Orca and its pages enough time. */
const patient = {
  timeout: 180_000,
};

/** Read a successful answer without a result that matters. */
const done = S.Struct({
  /** Orca did what it was asked. */
  ok: S.Literal(true),
});

/** Read the answer of `status`. */
const statusAnswer = S.Struct({
  /** Receive the report. */
  result: S.Struct({
    /** Receive the running process. */
    runtime: S.Struct({
      /** Identify the process. */
      runtimeId: S.String,

      /** Name the build. */
      appVersion: S.String,
    }),
  }),
});

/** Read the answer of `tab create`. */
const createdTab = S.Struct({
  /** Receive the new page. */
  result: S.Struct({
    /** Identify the page. */
    browserPageId: S.String,
  }),
});

/** Read the answer of `tab list`. */
const listedTabs = S.Struct({
  /** Receive the list. */
  result: S.Struct({
    /** Receive every page of the worktree. */
    tabs: S.Array(
      S.Struct({
        /** Identify the page. */
        browserPageId: S.String,

        /** Identify its profile. A closed page keeps its row for some seconds, without a profile. */
        profileId: S.NullOr(S.String),
      }),
    ),
  }),
});

/** Read the answer of `tab profile create`. */
const createdProfile = S.Struct({
  /** Receive the answer of Orca. */
  result: S.Struct({
    /** Receive the new profile. */
    profile: S.Struct({
      /** Identify the profile. */
      id: S.String,
    }),
  }),
});

/** Read the answer of `tab profile list`. */
const listedProfiles = S.Struct({
  /** Receive the list. */
  result: S.Struct({
    /** Receive every profile. */
    profiles: S.Array(
      S.Struct({
        /** Receive the label. */
        label: S.String,
      }),
    ),
  }),
});

/** Read the answer of `snapshot`. */
const snapshotAnswer = S.Struct({
  /** Receive the page as text. */
  result: S.Struct({
    /** Receive one node per line. */
    snapshot: S.String,

    /** Receive the handles. */
    refs: S.Record(
      S.String,
      S.Struct({
        /** Receive the role. */
        role: S.String,

        /** Receive the accessible name. */
        name: S.String,
      }),
    ),
  }),
});

/** Create a repository with one commit that is removed with the scope. */
const disposableRepository = Effect.gen(function* createRepository() {
  const { directory } = yield* temporary;

  const root = realpathSync(directory);

  fixtureGit(root, root, "init", "-q");

  fixtureGit(
    root,
    root,
    "-c",
    "user.name=Tessera",
    "-c",
    "user.email=test@tessera.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "start",
  );

  return root;
});

/** Split the page of a target into its profile and its Orca page. */
function partsOf({ page }: PageTarget) {
  const [profile = "", tab = ""] = page.split("/");

  return {
    profile,
    tab,
  };
}

/** Keep the answer unless the command failed, which fails the test. */
function mustSucceed<A, E>(command: Effect.Effect<A, E>) {
  return Effect.orDie(command);
}

/** Start one Orca with two repositories, the demo site and the two pages of somebody else. */
const openScene = Effect.fn(function* startScene() {
  const first = yield* disposableRepository;

  const second = yield* disposableRepository;

  const runtime = yield* orca(first);

  yield* runtime.command(done, "repo", "add", "--path", second);

  const site = yield* demoSite();

  const canary = yield* openCanary;

  const unrelated = yield* runtime.command(
    createdTab,
    "tab",
    "create",
    "--url",
    `${site.origin}/unmarked`,
    "--worktree",
    `path:${first}`,
  );

  const decoy = yield* runtime.command(
    createdTab,
    "tab",
    "create",
    "--url",
    `${site.origin}/`,
    "--worktree",
    `path:${second}`,
  );

  const { result } = yield* runtime.command(statusAnswer, "status");

  return {
    first,
    second,
    runtime,
    site,
    canary,
    decoy: decoy.result.browserPageId,
    unrelated: unrelated.result.browserPageId,
    host: {
      adapter: "orca",
      build: result.runtime.appVersion,
      instance: result.runtime.runtimeId,
      profile: "isolated",
    },
    gateName: `t${randomUUID().replaceAll("-", "")}`,
    captureRoot: join(realpathSync("/tmp"), "orca-browser-screenshots"),
  };
});

/** Everything that runs around one check. */
type Scene = Effect.Success<ReturnType<typeof openScene>>;

/** Put a cookie of somebody else into a profile, under the host name of the gate. */
function plantCookie({ runtime, first, canary, gateName }: Scene, profile: string) {
  return Effect.gen(
    /** Visit the canary site in the profile and close the page again. */
    function* visitCanary() {
      const before = canary.received();

      const { result } = yield* runtime.command(
        createdTab,
        "tab",
        "create",
        "--url",
        `http://${gateName}.localhost:${canary.port}/`,
        "--worktree",
        `path:${first}`,
        "--profile",
        profile,
      );

      /** Fail until the canary site was asked. */
      const asked = Effect.suspend(
        /** Read the count now. */
        function readCount() {
          return canary.received() > before ? Effect.void : Effect.fail("not asked");
        },
      );

      yield* Effect.retry(asked, {
        schedule: Schedule.spaced(100),
        times: 100,
      });

      yield* runtime.command(
        done,
        "tab",
        "close",
        "--page",
        result.browserPageId,
        "--worktree",
        `path:${first}`,
      );
    },
  ).pipe(Effect.orDie);
}

/** Build the adapter of a scene together with the real faults and the record of its commands. */
function faultyOrca(scene: Scene) {
  const { runtime, first, second, decoy, captureRoot } = scene;

  const sent: (readonly string[])[] = [];

  let sharesCookie = false;

  const plain = orcaCommand({
    binary: runtime.binary,
    home: runtime.home,
    path: process.env.PATH ?? "",
    userData: runtime.profile,
  });

  /** Plant the cookie right after the profile of the check exists. */
  function afterCommand(args: readonly string[], { stdout }: OrcaAnswer) {
    const isNewProfile = args.slice(0, 3).join(" ") === "tab profile create";

    const needsCookie = isNewProfile && sharesCookie;

    if (!needsCookie) {
      return Effect.void;
    }

    const { result } = S.decodeUnknownSync(S.fromJsonString(createdProfile))(stdout);

    return plantCookie(scene, result.profile.id);
  }

  /** Record each command of the adapter. */
  const command: OrcaCommand = function sendRecorded(args) {
    sent.push(args);

    return plain(args).pipe(
      Effect.tap(
        /** Make the change that follows this command. */
        function follow(answer) {
          return afterCommand(args, answer);
        },
      ),
    );
  };

  const real = orcaBrowser({
    command,
    worktree: first,
    workspace: "lease-orca",
    captureRoot,
  });

  /** Run a command about the page of the check in its worktree. */
  function onPage(page: PageTarget, ...args: string[]) {
    const { tab } = partsOf(page);

    const command = runtime.command(done, ...args, "--page", tab, "--worktree", `path:${first}`);

    return Effect.asVoid(mustSucceed(command));
  }

  /** Close the page as its user would. */
  function close(page: PageTarget) {
    return onPage(page, "tab", "close");
  }

  /** Close the page and open the same address in the same profile. */
  function replace(page: PageTarget) {
    const { profile } = partsOf(page);

    const create = runtime.command(
      done,
      "tab",
      "create",
      "--url",
      page.address,
      "--worktree",
      `path:${first}`,
      "--profile",
      profile,
    );

    return Effect.andThen(close(page), Effect.asVoid(mustSucceed(create)));
  }

  /** Reload the page, or send it to an address. */
  function move(page: PageTarget, address: string | undefined) {
    const args = address === undefined ? ["reload"] : ["goto", "--url", address];

    return onPage(page, ...args);
  }

  const activate = Effect.asVoid(
    mustSucceed(
      runtime.command(
        done,
        "tab",
        "switch",
        "--page",
        decoy,
        "--worktree",
        `path:${second}`,
        "--focus",
      ),
    ),
  );

  const share = Effect.sync(
    /** Let the next new profile receive the cookie, because it does not exist yet. */
    function shareCookie() {
      sharesCookie = true;
    },
  );

  const browser = faultyBrowser(real, {
    closePage: close,
    replacePage: replace,
    movePage: move,
    activateDecoy: activate,
    shareCookie: share,
    detach: runtime.shutdown,
  });

  return {
    ...browser,
    sent,
  };
}

/** List the open Orca pages of one worktree. */
function tabsOf({ runtime }: Scene, root: string) {
  return Effect.map(
    runtime.command(listedTabs, "tab", "list", "--worktree", `path:${root}`),
    /** Keep the IDs of the pages that still have a profile. */
    function idsOf({ result }) {
      return result.tabs
        .filter(
          /** The page is open. */
          function isOpen({ profileId }) {
            return profileId !== null;
          },
        )
        .map(
          /** Read one ID. */
          function idOf({ browserPageId }) {
            return browserPageId;
          },
        );
    },
  );
}

/** List the labels of all profiles. */
function profileLabels({ runtime }: Scene) {
  return Effect.map(
    runtime.command(listedProfiles, "tab", "profile", "list"),
    /** Keep the labels. */
    function labelsOf({ result }) {
      return result.profiles.map(
        /** Read one label. */
        function labelOf({ label }) {
          return label;
        },
      );
    },
  );
}

/** Read the elements of a page with the reader of the adapter. */
function elementsOf({ runtime }: Scene, root: string, page: string) {
  return Effect.map(
    runtime.command(snapshotAnswer, "snapshot", "--page", page, "--worktree", `path:${root}`),
    /** Parse the text. */
    function parse({ result }) {
      return readSnapshot(result.snapshot, result.refs) ?? [];
    },
  );
}

/** Expect both pages of somebody else, and nothing done to the decoy. */
function expectForeignPagesUntouched(scene: Scene) {
  return Effect.gen(
    /** Look at both worktrees and the decoy. */
    function* lookAtForeignPages() {
      const ownTabs = yield* tabsOf(scene, scene.first);

      const otherTabs = yield* tabsOf(scene, scene.second);

      const elements = yield* elementsOf(scene, scene.second, scene.decoy);

      expect(ownTabs).toContain(scene.unrelated);
      expect(otherTabs).toContain(scene.decoy);
      expect(demoTraces(elements)).toStrictEqual(untouchedDemo);
    },
  );
}

test.runIf(live).each(browserCases)(
  "Orca decides $name like any other",
  patient,

  /** Every host shares one table of verdicts. */
  async function decideSharedCase({ check, prepare, expected }) {
    const scenario = Effect.gen(
      /** Run one case with a real fault, then look at what it left. */
      function* runSharedCase() {
        const scene = yield* openScene();

        const { adapter, faults } = faultyOrca(scene);

        const gate = yield* openGate(scene.site.origin, scene.gateName);

        const operationId = `OP-${randomUUID()}`;

        prepare(faults);

        const outcome = yield* runCheck(adapter, gate, check, {
          operationId,

          /** Keep nothing of the opened page. */
          opened: function saveNothing() {
            return Effect.void;
          },
        });

        expect(outcome).toStrictEqual({
          ...expected,
          host: scene.host,
        });

        // A detached Orca answers no further question.
        if (expected.cleanup === "closed") {
          const labels = yield* profileLabels(scene);

          expect(labels).not.toContain(operationId);

          yield* expectForeignPagesUntouched(scene);
        }
      },
    );

    await Effect.runPromise(Effect.scoped(scenario));
  },
);

/** Register the real browser under its own name. */
const openOrcaTools = Effect.fn(function* openRealTools(adapter: BrowserAdapter) {
  return yield* openTools(
    {
      adapter,
    },
    {
      name: "orca",
    },
  );
});

postgresSuite(
  "Orca browser tools: the whole way",
  /** Follow a check from the launch to the accepted report. */
  function registerWholeWay(fixture) {
    test.runIf(live).each([
      {
        name: "a pass on Orca completes the run",
        check: passingCheck,
        verdict: "passed",
        run: "succeeded",
      },
      {
        name: "a failure on Orca fails the run",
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
            const scene = yield* openScene();

            const { adapter } = faultyOrca(scene);

            const pictures: string[] = [];

            const world = yield* openOrcaTools({
              ...adapter,

              /** Note the file of each picture. */
              capture: function captureAndLocate(target) {
                return Effect.tap(
                  adapter.capture(target),
                  /** Keep the path. */
                  function note({ place, claim }) {
                    pictures.push(join(place.directory, claim.path));

                    return Effect.void;
                  },
                );
              },
            });

            const { host, observations } = browserHost(world.operations);

            yield* startHarness(host, browserPlan(check, "orca"));

            const finished = yield* driveRun(host);

            const records = yield* storedImports;

            const [report, capture] = records;

            const result = parseJson(observations[0] ?? "null");

            const reportBytes = yield* storedReport(report?.digest ?? "");

            const pictureBytes = yield* readArtifact(owner, {
              ownerId: owner.actorId,
              digest: capture?.digest ?? "",
            });

            const evaluation = evaluateCheck(check, verdict, records);

            const expected = {
              status: verdict,
              candidate,
              host: {
                adapter: "orca",
                build: scene.host.build,
              },
              capture: {
                ownerId: owner.actorId,
                digest: sha256(pictureBytes),
                size: pictureBytes.byteLength,
              },
              cleanup: "closed",
            };

            expect(finished.status).toBe(run);
            expect(result).toMatchObject(expected);
            expect(reportBytes).toMatchObject(expected);
            expect([...pictureBytes.subarray(0, 8)]).toStrictEqual([
              0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            ]);
            expect(pictures.map(existsSync)).toStrictEqual([false]);
            expect(evaluation.verdicts).toStrictEqual([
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
                      operationId: report?.operationId,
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

/** Count the clicks among the recorded commands. */
function clicksIn(sent: readonly (readonly string[])[]) {
  return sent.filter(
    /** The command is a click. */
    function isClick([name]) {
      return name === "click";
    },
  ).length;
}

test.runIf(live).each(leavingCases)(
  "Orca keeps the check on its site after $name",
  patient,

  /** Nothing reaches the other origin, and no file is saved. */
  async function stayOnSite({ link, refusals }) {
    const scenario = Effect.gen(
      /** Click the link and look for traces outside. */
      function* clickAway() {
        const scene = yield* openScene();

        const { adapter, sent } = faultyOrca(scene);

        const gate = yield* openGate(scene.site.origin, scene.gateName);

        // Only the presence of the demo's own file name is read in the person's directory.
        const userFile = join(homedir(), "Downloads", "demo.bin");

        const outcome = yield* runCheck(adapter, gate, leavingCheck(link), {
          operationId: `OP-${randomUUID()}`,

          /** Keep nothing of the opened page. */
          opened: function saveNothing() {
            return Effect.void;
          },
        });

        expect(clicksIn(sent)).toBe(1);
        expect(outcome).toStrictEqual({
          status: "failed",
          assertions: [
            {
              id: "not-pressed",
              status: "failed",
            },
          ],
          gate: {
            refused: refusals,
          },
          capture: null,
          cleanup: "closed",
          host: scene.host,
        });
        expect(scene.site.outside.received()).toBe(0);
        expect(gate.log.refused).toHaveLength(refusals);
        expect(filesIn(join(scene.runtime.home, "Downloads"))).toStrictEqual([]);
        expect(existsSync(userFile)).toBe(false);

        yield* expectForeignPagesUntouched(scene);
      },
    );

    await Effect.runPromise(Effect.scoped(scenario));
  },
);

test.runIf(live)(
  "Orca keeps the cookie of another isolated profile away from the check",
  patient,

  /** The case "a foreign cookie" is the control, where the profile is shared. */
  async function isolateCookie() {
    const scenario = Effect.gen(
      /** Give another profile the cookie, then run a check under the same host name. */
      function* checkBesideCookie() {
        const scene = yield* openScene();

        const { adapter } = faultyOrca(scene);

        const gate = yield* openGate(scene.site.origin, scene.gateName);

        const { result } = yield* scene.runtime.command(
          createdProfile,
          "tab",
          "profile",
          "create",
          "--label",
          "canary",
          "--scope",
          "isolated",
        );

        yield* plantCookie(scene, result.profile.id);

        const outcome = yield* runCheck(adapter, gate, cookieCheck, {
          operationId: `OP-${randomUUID()}`,

          /** Keep nothing of the opened page. */
          opened: function saveNothing() {
            return Effect.void;
          },
        });

        expect(outcome).toStrictEqual({
          status: "passed",
          assertions: [
            {
              id: "no-cookie",
              status: "passed",
            },
          ],
          gate: {
            refused: 0,
          },
          capture: null,
          cleanup: "closed",
          host: scene.host,
        });
        expect(gate.log.foreignCookies).toBe(0);
      },
    );

    await Effect.runPromise(Effect.scoped(scenario));
  },
);

/** Read the label of the only profile that the adapter created. */
function labelIn(sent: readonly (readonly string[])[]) {
  const create = sent.find(
    /** The command creates a profile. */
    function isCreate(args) {
      return args.slice(0, 3).join(" ") === "tab profile create";
    },
  );

  return create?.[create.indexOf("--label") + 1];
}

postgresSuite(
  "Orca browser tools: a stopped client",
  /** Stop a host between two actions and let another one take over. */
  function registerStop(fixture) {
    test.runIf(live)(
      "a client of Orca that stops after the first action repeats nothing and cleans up",
      patient,

      /** The next owner only cleans up and settles. */
      async function recoverAfterStop() {
        const scenario = Effect.gen(
          /** Stop the first host, then take over after its lease. */
          function* stopAndRecover() {
            const scene = yield* openScene();

            const { adapter, sent, ownPage } = faultyOrca(scene);

            const world = yield* stopRun(
              {
                adapter,
              },
              "first action",
              twoStepCheck,
            );

            const target = ownPage();

            const elements = yield* adapter.read(target);

            const { host, observations } = yield* nextHost(world);

            yield* endLease;

            yield* driveRun(host);

            const tabs = yield* tabsOf(scene, scene.first);

            const labels = yield* profileLabels(scene);

            const afterClose = yield* Effect.result(
              elementsOf(scene, scene.first, partsOf(target).tab),
            );

            expect(shownBy(elements, demo.presses.name)).toBe("1");
            expect(parseJson(observations.at(-1) ?? "null")).toMatchObject({
              status: "inconclusive",
              reason: "uncertain",
              cleanup: "closed",
            });
            expect(clicksIn(sent)).toBe(1);
            expect(tabs).not.toContain(partsOf(target).tab);
            expect(Result.isFailure(afterClose)).toBe(true);
            expect(labels).not.toContain(labelIn(sent));

            yield* expectForeignPagesUntouched(scene);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "Orca browser tools: availability",
  /** Take Orca away before the launch. */
  function registerAbsence(fixture) {
    test.runIf(live)(
      "an absent Orca refuses the launch before any record and is named unavailable",
      patient,

      /** No other tool replaces the bound one. */
      async function refuseAbsentOrca() {
        const scenario = Effect.gen(
          /** Stop Orca, then launch and look for traces. */
          function* launchWithoutOrca() {
            const scene = yield* openScene();

            const { adapter } = faultyOrca(scene);

            const world = yield* openOrcaTools(adapter);

            yield* scene.runtime.shutdown;

            const { host } = browserHost({
              ...world.operations,

              /** Ask the browser without opening anything. */
              available: function askBrowser() {
                return isBrowserReady(adapter);
              },
            });

            const ready = yield* isBrowserReady(adapter);

            const unavailable = yield* unavailableTools(new Map([["browser-check", adapter]]));

            const outcome = yield* Effect.result(
              startHarness(host, browserPlan(passingCheck, "orca")),
            );

            const sql = yield* SqlClient.SqlClient;

            const runs = yield* sql`select 1 from tessera_harness`;

            expect(ready).toBe(false);
            expect(unavailable).toStrictEqual(new Set(["browser-check"]));
            expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({
              reason: "Invalid",
            });
            expect(runs).toEqual([]);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);
