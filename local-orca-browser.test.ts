import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Result, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { orca, temporary } from "./api/orca-fixture.ts";
import type { BrowserCheck, Element } from "./core/browser.ts";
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
import {
  browserCases,
  demo,
  demoSite,
  type CaseFaults,
  type Moment,
  type NamedCall,
} from "./runtime/browser-fixture.ts";
import { openGate } from "./runtime/browser-gate.ts";
import {
  BrowserFailure,
  runCheck,
  type BrowserAdapter,
  type PageTarget,
} from "./runtime/browser.ts";
import { orcaBrowser } from "./runtime/orca-browser.ts";
import { readSnapshot } from "./runtime/orca-snapshot.ts";
import { orcaCommand, type OrcaAnswer, type OrcaCommand } from "./runtime/orca-work.ts";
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

/** Run a site on another loopback port that gives every visitor a cookie. */
const openCanary = Effect.gen(function* startCanary() {
  let requests = 0;

  const server = createServer(
    /** Count the request and set the cookie. */
    function giveCookie(_request, response) {
      requests += 1;

      response.setHeader("set-cookie", "canary=1; Path=/");

      response.end("canary");
    },
  );

  /** Listen on a free port. */
  async function listen() {
    server.listen(0, "127.0.0.1");

    await once(server, "listening");

    const address = server.address();

    const hasPort = typeof address === "object" && address !== null;

    if (!hasPort) {
      throw Error("The canary site has no TCP port");
    }

    return address.port;
  }

  /** Drop the connections and free the port. */
  function close() {
    return Effect.sync(
      /** Close the server. */
      function closeServer() {
        server.close();

        server.closeAllConnections();
      },
    );
  }

  const port = yield* Effect.acquireRelease(Effect.promise(listen), close);

  /** Read the count as it is now. */
  function received() {
    return requests;
  }

  return {
    port,
    received,
  };
});

/** A change to the real browser that waits for its moment. */
type Plan = {
  /** Supply the moment to wait for. */
  readonly moment: Moment;

  /** Make the change. */
  readonly change: Effect.Effect<void>;
};

/** Both names mean the same call. */
function isSameCall(left: NamedCall, right: NamedCall) {
  return left.call === right.call && left.nth === right.nth;
}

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

  const calls: NamedCall["call"][] = [];

  const plans: Plan[] = [];

  const losses: NamedCall[] = [];

  const sent: (readonly string[])[] = [];

  let own: PageTarget | undefined;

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

  /** Read the page of the check, or fail a case that opened none. */
  function ownPage() {
    if (own === undefined) {
      throw Error("This fault needs an open page of a check");
    }

    return own;
  }

  /** Run a command about the page of the check in its worktree. */
  function onOwnPage(...args: string[]) {
    const { tab } = partsOf(ownPage());

    return mustSucceed(
      runtime.command(done, ...args, "--page", tab, "--worktree", `path:${first}`),
    );
  }

  /** Let a change wait for its moment. */
  function plan(moment: Moment, change: Effect.Effect<void>) {
    plans.push({
      moment,
      change,
    });
  }

  const close = Effect.suspend(
    /** Close the page as its user would. */
    function closeOwnPage() {
      return Effect.asVoid(onOwnPage("tab", "close"));
    },
  );

  const replace = Effect.suspend(
    /** Close the page and open the same address in the same profile. */
    function replaceOwnPage() {
      const { address } = ownPage();

      const { profile } = partsOf(ownPage());

      const create = runtime.command(
        done,
        "tab",
        "create",
        "--url",
        address,
        "--worktree",
        `path:${first}`,
        "--profile",
        profile,
      );

      return Effect.andThen(close, Effect.asVoid(mustSucceed(create)));
    },
  );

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

  const faults: CaseFaults = {
    /** Lose the answer of a later call. */
    loseAnswer: function lose(call) {
      losses.push(call);
    },

    /** Close the page at the moment. */
    closePage: function planClose(moment) {
      plan(moment, close);
    },

    /** Replace the page at the moment. */
    replacePage: function planReplacement(moment) {
      plan(moment, replace);
    },

    /** Reload the top document, or send it to an address. */
    moveTop: function planMove(moment, address) {
      const move = Effect.suspend(
        /** Find the page at the moment of the fault. */
        function moveOwnPage() {
          const args = address === undefined ? ["reload"] : ["goto", "--url", address];

          return Effect.asVoid(onOwnPage(...args));
        },
      );

      plan(moment, move);
    },

    /** Activate the decoy at the moment. */
    switchActive: function planSwitch(moment) {
      plan(moment, activate);
    },

    /** Share a cookie with the profile that the next `open` creates. */
    foreignCookie: function planCookie() {
      sharesCookie = true;
    },

    /** Stop Orca at the moment. */
    detach: function planDetach(moment) {
      plan(moment, runtime.shutdown);
    },
  };

  /** Run one call between its two moments. A lost answer comes after the effect. */
  function perform<A>(call: NamedCall["call"], work: Effect.Effect<A, BrowserFailure>) {
    return Effect.gen(
      /** Count the call when it runs. */
      function* runCall() {
        calls.push(call);

        const made: NamedCall = {
          call,
          nth: calls.filter(
            /** Keep the calls of this operation. */
            function isSameOperation(earlier) {
              return earlier === call;
            },
          ).length,
        };

        /** Make every change that waits for this side of the call. */
        function reach(when: Moment["when"]) {
          const due = plans.filter(
            /** The change waits for this call and this side. */
            function isDue({ moment }) {
              return moment.when === when && isSameCall(moment, made);
            },
          );

          return Effect.forEach(
            due,
            /** Make one change. */
            function strike({ change }) {
              return change;
            },
          );
        }

        yield* reach("before");

        const answer = yield* work;

        yield* reach("after");

        const isLost = losses.some(
          /** The loss is meant for this call. */
          function isMeant(loss) {
            return isSameCall(loss, made);
          },
        );

        if (isLost) {
          return yield* new BrowserFailure({
            reason: "uncertain",
          });
        }

        return answer;
      },
    );
  }

  const adapter: BrowserAdapter = {
    capabilities: real.capabilities,
    captureNeeds: real.captureNeeds,
    identify: perform("identify", real.identify),

    /** Note the page of the check. */
    open: function openAndNote(operationId, address) {
      return perform(
        "open",
        Effect.tap(
          real.open(operationId, address),
          /** Keep the target for the faults and the assertions. */
          function note(target) {
            own = target;

            return Effect.void;
          },
        ),
      );
    },

    /** Read the state between the moments. */
    state: function readState(target) {
      return perform("state", real.state(target));
    },

    /** Read the page between the moments. */
    read: function readPage(target) {
      return perform("read", real.read(target));
    },

    /** Act between the moments. */
    act: function actOnPage(target, ref, step) {
      return perform("act", real.act(target, ref, step));
    },

    /** Capture between the moments. */
    capture: function capturePage(target) {
      return perform("capture", real.capture(target));
    },

    /** Search between the moments. */
    find: function findPage(intent) {
      return perform("find", real.find(intent));
    },

    /** Close between the moments. */
    close: function closePage(target) {
      return perform("close", real.close(target));
    },
  };

  return {
    adapter,
    faults,
    sent,
    ownPage,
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

/** Read what an element with this name shows. */
function shownBy(elements: readonly Element[], wanted: string) {
  const element = elements.find(
    /** The element has the name. */
    function isWanted({ name }) {
      return name === wanted;
    },
  );

  return element?.value ?? element?.text;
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
      expect({
        presses: shownBy(elements, demo.presses.name),
        note: shownBy(elements, demo.field.name),
        echo: shownBy(elements, demo.echo.name),
      }).toStrictEqual({
        presses: "0",
        note: "",
        echo: "",
      });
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

/** Click one link, then ask for text that only the page before the click shows. */
function leavingCheck(link: BrowserCheck["marker"]): BrowserCheck {
  return {
    path: "/",
    marker: demo.marker,
    steps: [
      {
        action: "click",
        target: link,
      },
    ],
    assertions: [
      {
        id: "not-pressed",
        kind: "text",
        target: demo.presses,
        equals: "0",
      },
    ],
    capture: false,
  };
}

/** List the files of a directory, which may be missing. */
function filesIn(directory: string) {
  return existsSync(directory) ? readdirSync(directory) : [];
}

test.runIf(live).each([
  {
    name: "a link to another origin",
    link: demo.outsideLink,
    refusals: 0,
  },
  {
    name: "a redirect to another origin",
    link: demo.redirectLink,
    refusals: 1,
  },
  {
    name: "a download",
    link: demo.downloadLink,
    refusals: 1,
  },
])(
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

/** Look at the cookies of the candidate and take no action. */
const cookieCheck: BrowserCheck = {
  path: "/cookie",
  marker: demo.marker,
  steps: [],
  assertions: [
    {
      id: "no-cookie",
      kind: "text",
      target: demo.cookies,
      equals: "none",
    },
  ],
  capture: false,
};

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
