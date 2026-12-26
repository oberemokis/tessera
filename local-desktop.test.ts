import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { OpenCode } from "@opencode/client";
import { Effect, Result, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, expect, test } from "vitest";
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
import { browserCases, demo, demoSite, type Moment } from "./runtime/browser-fixture.ts";
import { openGate } from "./runtime/browser-gate.ts";
import {
  runCheck,
  type BrowserAdapter,
  type CheckOperation,
  type HostIdentity,
  type PageTarget,
} from "./runtime/browser.ts";
import {
  copyDesktop,
  createSession,
  desktop,
  heldService,
  removeDesktop,
  sessionBrowser,
  type DesktopCopy,
} from "./runtime/desktop-fixture.ts";
import { openCodeOutputs } from "./runtime/native-output.ts";
import { openCodeBrowser, type BrowserClient } from "./runtime/opencode-browser.ts";
import { readSnapshot } from "./runtime/opencode-snapshot.ts";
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

/** Run a case only against a real OpenCode Desktop, which the variable names. */
const live = Boolean(process.env.TESSERA_TEST_DESKTOP);

/** Give a real desktop and its pages enough time. */
const patient = {
  timeout: 180_000,
};

/** Allow 120 seconds to copy and to remove the application, in milliseconds. */
const copyLimit = 120_000;

/** Hold the copy of the application that every desktop of this file runs, one after another. */
let copied: DesktopCopy | undefined;

beforeAll(
  /** Copy the installed application once, and only for a live run. */
  async function copyOnce() {
    if (live) {
      copied = await copyDesktop();
    }
  },
  copyLimit,
);

afterAll(
  /** Remove the copy if there is one. */
  async function removeCopy() {
    if (copied !== undefined) {
      await removeDesktop(copied);
    }
  },
  copyLimit,
);

/** Read the copy, or fail a case that runs without one. */
function sharedCopy() {
  if (copied === undefined) {
    throw Error("The application was not copied");
  }

  return copied;
}

/** Name a gate, whose host name is used by one operation only. */
function newGateName() {
  return `t${randomUUID().replaceAll("-", "")}`;
}

/** Record the name of every program that is run. Every request still goes to the service. */
function recordedClient(client: BrowserClient, ran: string[]): BrowserClient {
  const { automation } = client.experimental;

  const names = new Map<string, string>();

  return {
    experimental: {
      automation: {
        create:
          /** Note which row holds which program. */
          async function createAndNote(input, options) {
            const saved = await automation.create(input, options);

            names.set(saved.id, String(input.name));

            return saved;
          },
        run:
          /** Note the program before it runs. */
          function noteAndRun(input, options) {
            ran.push(names.get(input.automationID) ?? "");

            return automation.run(input, options);
          },
        get: automation.get,
        delete: automation.delete,
      },
    },
    server: client.server,
  };
}

/**
 * Start a service and a desktop, open the demo site and the two pages of somebody else, and build
 * the adapter under test.
 */
const openScene = Effect.fn(
  /** Everything closes with the scope of the test. */
  function* startScene(gateName: string = newGateName()) {
    const service = yield* heldService;

    const check = yield* createSession(service, "check");

    const elsewhere = yield* createSession(service, "elsewhere");

    const app = yield* desktop(sharedCopy(), service);

    yield* app.show(check);

    const site = yield* demoSite();

    const canary = yield* openCanary;

    const person = sessionBrowser(service, check);

    const decoy = yield* person.open(`${site.origin}/`);

    const unrelated = yield* person.open(`${site.origin}/unmarked`);

    const client = OpenCode.make({
      baseUrl: service.baseUrl,
      headers: service.headers,
    });

    const { pid, version } = yield* Effect.promise(
      /** Ask which process serves. */
      function readInfo() {
        return client.server.info();
      },
    );

    const ran: string[] = [];

    // The service writes the pictures below its own home, which is beside its directory.
    const captureRoot = join(dirname(service.directory), "cache", "opencode", "browser-exports");

    const adapter = openCodeBrowser({
      client: recordedClient(client, ran),
      sessionID: check,
      workspace: "lease-desktop",
      captureRoot,
      desktop: {
        build: app.build,
        profile: "isolated",
      },
    });

    const host: HostIdentity = {
      adapter: "opencode",
      build: `desktop ${app.build}, service ${version}`,
      instance: String(pid),
      profile: "isolated",
    };

    // Hold the tabs that the person opens in the place of a page of a check.
    const replacements: string[] = [];

    return {
      service,
      client,
      check,
      elsewhere,
      app,
      site,
      canary,
      person,
      decoy,
      unrelated,
      adapter,
      host,
      ran,
      replacements,
      gateName,
    };
  },
);

/** Everything that runs around one check. */
type Scene = Effect.Success<ReturnType<typeof openScene>>;

/** Visit the canary site under the host name of a gate, so that the profile keeps its cookie. */
function visitCanary(
  person: ReturnType<typeof sessionBrowser>,
  canary: Scene["canary"],
  gateName: string,
) {
  return Effect.gen(
    /** Open the site, wait until it is asked and close the tab again. */
    function* visitOnce() {
      const before = canary.received();

      const tab = yield* person.open(`http://${gateName}.localhost:${canary.port}/`);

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

      yield* person.close(tab);
    },
  ).pipe(Effect.orDie);
}

/** Wait until the desktop no longer reports the focus on a page. It reports up to 300 ms later. */
function untilUnfocused(adapter: BrowserAdapter, page: PageTarget) {
  /** Fail while the page still has the focus. */
  const unfocused = adapter.state(page).pipe(
    Effect.flatMap(
      /** Judge one reading. */
      function judgeFocus({ focused }) {
        return focused === true ? Effect.fail("focused") : Effect.void;
      },
    ),
  );

  return Effect.retry(unfocused, {
    schedule: Schedule.spaced(50),
    times: 60,
  }).pipe(Effect.orDie);
}

/**
 * Build the adapter of a scene together with the faults that a person and the desktop make.
 * @param scene The running desktop and its pages.
 * @param takeFocus Takes the focus from the check and is waited for. Without it the decoy is only
 * brought to the front.
 */
function faultyDesktop(scene: Scene, takeFocus?: Effect.Effect<void>) {
  const { adapter, app, person, decoy, canary, gateName, replacements } = scene;

  /** Close the page as its user would. */
  function close({ page }: PageTarget) {
    return person.close(page);
  }

  /** Close the page and open its address again. */
  function replace(page: PageTarget) {
    return Effect.gen(
      /** Keep the new tab, which belongs to the person. */
      function* exchangeTab() {
        yield* close(page);

        const tab = yield* person.open(page.address);

        replacements.push(tab);
      },
    );
  }

  /** Reload the page, or send it to an address. */
  function move({ page }: PageTarget, address: string | undefined) {
    return address === undefined ? person.reload(page) : person.send(page, address);
  }

  /** Wait for the loss of the focus of the page that is open then. */
  function awaitLoss(): Effect.Effect<void> {
    return untilUnfocused(adapter, browser.ownPage());
  }

  const activateDecoy =
    takeFocus === undefined
      ? person.focus(decoy)
      : Effect.andThen(takeFocus, Effect.suspend(awaitLoss));

  const browser = faultyBrowser(adapter, {
    closePage: close,
    replacePage: replace,
    movePage: move,
    activateDecoy,
    shareCookie: visitCanary(person, canary, gateName),
    detach: app.shutdown,
  });

  return browser;
}

/** Keep nothing of the opened page. */
function saveNothing() {
  return Effect.void;
}

/** Name the operation of one direct check. */
function newOperation(): CheckOperation {
  return {
    operationId: `OP-${randomUUID()}`,
    opened: saveNothing,
  };
}

/** Read which programs the session of the check still has saved. */
function savedPrograms({ client, check }: Scene) {
  return Effect.promise(
    /** Ask the service once. */
    function listPrograms() {
      return client.experimental.automation.list({
        sessionID: check,
      });
    },
  );
}

/** A tab as its person sees it. */
type SeenTab = {
  /** Identify the tab. */
  readonly id: string;

  /** Receive the address of its top document. */
  readonly url: string;
};

/** The tab shows a page of a gate, whose host name ends like this. */
function isGatePage({ url }: SeenTab) {
  return URL.canParse(url) && new URL(url).hostname.endsWith(".localhost");
}

/** Read the ID of a tab. */
function idOf({ id }: SeenTab) {
  return id;
}

/**
 * Expect both pages of somebody else, nothing done to the decoy, no page of a gate but the ones that
 * the person opened, and no model call.
 */
function expectForeignPagesUntouched({ person, decoy, unrelated, replacements, service }: Scene) {
  return Effect.gen(
    /** Look at the tabs and read the decoy. */
    function* lookAtForeignPages() {
      const { tabs } = yield* person.look;

      const content = yield* person.read(decoy);

      const ids = tabs.map(idOf);

      const gatePages = tabs.filter(isGatePage).map(idOf);

      expect(ids).toContain(decoy);
      expect(ids).toContain(unrelated);
      expect(demoTraces(readSnapshot(content) ?? [])).toStrictEqual(untouchedDemo);
      expect(gatePages).toStrictEqual(replacements);
      expect(service.calls()).toBe(0);
    },
  );
}

/** Count the clicks among the programs that were run. */
function clicksIn(ran: readonly string[]) {
  return ran.filter(
    /** The program is a click. */
    function isClick(name) {
      return name === "tessera-browser-click";
    },
  ).length;
}

test.runIf(live).each(browserCases)(
  "Desktop decides $name like any other",
  patient,

  /** Every host shares one table of verdicts. */
  async function decideSharedCase({ name, check, prepare, expected }) {
    const scenario = Effect.gen(
      /** Run one case with a real fault, then look at what it left. */
      function* runSharedCase() {
        const scene = yield* openScene();

        const { adapter, faults } = faultyDesktop(scene);

        const gate = yield* openGate(scene.site.origin, scene.gateName);

        prepare(faults);

        const outcome = yield* runCheck(adapter, gate, check, newOperation());

        expect(outcome).toStrictEqual({
          ...expected,
          host: scene.host,
        });

        // A desktop that has ended answers no further question.
        if (expected.cleanup !== "closed") {
          return;
        }

        // The deadline of the marker may interrupt a reading, whose row then stays by design.
        if (name !== "a missing marker") {
          const programs = yield* savedPrograms(scene);

          expect(programs).toStrictEqual([]);
        }

        yield* expectForeignPagesUntouched(scene);
      },
    );

    await Effect.runPromise(Effect.scoped(scenario));
  },
);

/** Take the focus by bringing the decoy to the front. */
function takeByDecoy({ person, decoy }: Scene) {
  return person.focus(decoy);
}

/** Take the focus by showing another session, as its person would. */
function takeBySession({ app, elsewhere }: Scene) {
  return app.show(elsewhere).pipe(Effect.orDie);
}

/** Name the moment after the only action, before the picture. */
const afterLastAction: Moment = {
  call: "act",
  nth: 1,
  when: "after",
};

/** Name the moment at which the picture was just taken and is not yet accepted. */
const duringPicture: Moment = {
  call: "capture",
  nth: 1,
  when: "after",
};

test.runIf(live).each([
  {
    name: "the decoy comes forward",
    when: "before",
    take: takeByDecoy,
    moment: afterLastAction,
  },
  {
    name: "the decoy comes forward",
    when: "during",
    take: takeByDecoy,
    moment: duringPicture,
  },
  {
    name: "another session is shown",
    when: "before",
    take: takeBySession,
    moment: afterLastAction,
  },
  {
    name: "another session is shown",
    when: "during",
    take: takeBySession,
    moment: duringPicture,
  },
])(
  "Desktop gives no pass when $name $when the picture",
  patient,

  /** The whole run with a picture, which passes with the focus, is the control. */
  async function loseFocus({ take, moment }) {
    const scenario = Effect.gen(
      /** Take the focus at the moment and compare the whole outcome. */
      function* runWithoutFocus() {
        const scene = yield* openScene();

        const { adapter, faults } = faultyDesktop(scene, take(scene));

        const gate = yield* openGate(scene.site.origin, scene.gateName);

        faults.switchActive(moment);

        const outcome = yield* runCheck(adapter, gate, passingCheck, newOperation());

        expect(outcome).toStrictEqual({
          status: "inconclusive",
          reason: "unfocused",
          assertions: [
            {
              id: "pressed-once",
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

        yield* expectForeignPagesUntouched(scene);
      },
    );

    await Effect.runPromise(Effect.scoped(scenario));
  },
);

/** Register the real browser under its own name, with the reader of its pictures. */
const openDesktopTools = Effect.fn(
  /** Open both tools. */
  function* openRealTools(adapter: BrowserAdapter) {
    return yield* openTools(
      {
        adapter,
      },
      {
        name: "opencode",
        outputs: openCodeOutputs.implementation,
      },
    );
  },
);

postgresSuite(
  "Desktop browser tools: the whole way",
  /** Follow a check from the launch to the accepted report. */
  function registerWholeWay(fixture) {
    test.runIf(live).each([
      {
        name: "Desktop pass completes the run",
        check: passingCheck,
        verdict: "passed",
        run: "succeeded",
      },
      {
        name: "Desktop failure fails the run",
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

            const { adapter } = faultyDesktop(scene);

            const pictures: string[] = [];

            const world = yield* openDesktopTools({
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

            yield* startHarness(host, browserPlan(check, "opencode"));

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
                adapter: "opencode",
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

            yield* expectForeignPagesUntouched(scene);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

test.runIf(live).each(leavingCases)(
  "Desktop keeps the check on its site after $name",
  patient,

  /** Nothing reaches the other origin, and no file is saved. */
  async function stayOnSite({ link, refusals }) {
    const scenario = Effect.gen(
      /** Click the link and look for traces outside. */
      function* clickAway() {
        const scene = yield* openScene();

        const { adapter } = faultyDesktop(scene);

        const gate = yield* openGate(scene.site.origin, scene.gateName);

        // Only the presence of the demo's own file name is read in the person's directory.
        const userFile = join(homedir(), "Downloads", "demo.bin");

        const outcome = yield* runCheck(adapter, gate, leavingCheck(link), newOperation());

        expect(clicksIn(scene.ran)).toBe(1);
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
        expect(filesIn(join(scene.app.home, "Downloads"))).toStrictEqual([]);
        expect(existsSync(userFile)).toBe(false);

        yield* expectForeignPagesUntouched(scene);
      },
    );

    await Effect.runPromise(Effect.scoped(scenario));
  },
);

/** Give the profile of one desktop the cookie of the canary site, and end that desktop. */
function visitInOtherDesktop(gateName: string) {
  const visit = Effect.gen(
    /** Start a desktop with a service of its own and visit the site there. */
    function* visitWithOwnProfile() {
      const service = yield* heldService;

      const session = yield* createSession(service, "canary");

      const app = yield* desktop(sharedCopy(), service);

      yield* app.show(session);

      const canary = yield* openCanary;

      yield* visitCanary(sessionBrowser(service, session), canary, gateName);
    },
  );

  return Effect.scoped(visit);
}

test.runIf(live)(
  "Desktop keeps the cookie of another desktop profile away from the check",
  patient,

  /** The case "a foreign cookie" is the control, where the profile is shared. */
  async function isolateCookie() {
    const scenario = Effect.gen(
      /** Give another profile the cookie, then run a check under the same host name. */
      function* checkBesideCookie() {
        const gateName = newGateName();

        yield* visitInOtherDesktop(gateName);

        const scene = yield* openScene(gateName);

        const { adapter } = faultyDesktop(scene);

        const gate = yield* openGate(scene.site.origin, gateName);

        const outcome = yield* runCheck(adapter, gate, cookieCheck, newOperation());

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

        yield* expectForeignPagesUntouched(scene);
      },
    );

    await Effect.runPromise(Effect.scoped(scenario));
  },
);

postgresSuite(
  "Desktop browser tools: a stopped client",
  /** Stop a host between two actions and let another one take over. */
  function registerStop(fixture) {
    test.runIf(live)(
      "Desktop client that stops after the first action repeats nothing and cleans up",
      patient,

      /** The next owner only cleans up and settles. */
      async function recoverAfterStop() {
        const scenario = Effect.gen(
          /** Stop the first host, then take over after its lease. */
          function* stopAndRecover() {
            const scene = yield* openScene();

            const { adapter, ownPage } = faultyDesktop(scene);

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

            const { tabs } = yield* scene.person.look;

            expect(shownBy(elements, demo.presses.name)).toBe("1");
            expect(parseJson(observations.at(-1) ?? "null")).toMatchObject({
              status: "inconclusive",
              reason: "uncertain",
              cleanup: "closed",
            });
            expect(clicksIn(scene.ran)).toBe(1);
            expect(tabs.map(idOf)).not.toContain(target.page);

            yield* expectForeignPagesUntouched(scene);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);

postgresSuite(
  "Desktop browser tools: availability",
  /** Take the desktop away before the launch. */
  function registerAbsence(fixture) {
    test.runIf(live)(
      "Desktop that has ended refuses the launch before any record and is named unavailable",
      patient,

      /** No other tool replaces the bound one. */
      async function refuseAbsentDesktop() {
        const scenario = Effect.gen(
          /** End the desktop, then launch and look for traces. */
          function* launchWithoutDesktop() {
            const scene = yield* openScene();

            const { adapter } = faultyDesktop(scene);

            const world = yield* openDesktopTools(adapter);

            yield* scene.app.shutdown;

            const { host } = browserHost({
              ...world.operations,

              /** Ask the browser without opening anything. */
              available: function askBrowser() {
                return isBrowserReady(adapter);
              },
            });

            /** Fail while the service has not noticed the end of the desktop. */
            const noticed = Effect.flatMap(
              isBrowserReady(adapter),
              /** Judge one answer. */
              function judgeAnswer(isReady) {
                return isReady ? Effect.fail("ready") : Effect.void;
              },
            );

            yield* Effect.retry(noticed, {
              schedule: Schedule.spaced(100),
              times: 50,
            });

            const ready = yield* isBrowserReady(adapter);

            const unavailable = yield* unavailableTools(new Map([["browser-check", adapter]]));

            const outcome = yield* Effect.result(
              startHarness(host, browserPlan(passingCheck, "opencode")),
            );

            const sql = yield* SqlClient.SqlClient;

            const runs = yield* sql`select 1 from tessera_harness`;

            expect(ready).toBe(false);
            expect(unavailable).toStrictEqual(new Set(["browser-check"]));
            expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({
              reason: "Invalid",
            });
            expect(runs).toEqual([]);
            expect(scene.service.calls()).toBe(0);
          },
        );

        await runScenario(fixture, scenario);
      },
    );
  },
);
