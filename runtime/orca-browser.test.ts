import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { BrowserCheck, Element } from "../core/browser.ts";
import { sha256 } from "../digest.ts";
import {
  browserCases,
  controlledBrowser,
  demoSite,
  type BrowserCase,
  type ControlledBrowser,
  type PageEvent,
} from "./browser-fixture.ts";
import { openGate } from "./browser-gate.ts";
import {
  runCheck,
  type BrowserAdapter,
  type BrowserFailure,
  type CheckOperation,
  type HostIdentity,
  type PageTarget,
} from "./browser.ts";
import { orcaOutputs } from "./native-output.ts";
import { uncertain } from "./operations.ts";
import { orcaBrowser } from "./orca-browser.ts";
import type { OrcaAnswer, OrcaCommand } from "./orca-work.ts";

/** Name the worktree that every command selects. */
const worktree = "/work/tessera-checks";

/** Name the selector of the worktree. */
const selector = `path:${worktree}`;

/** Name the lease of the worktree. */
const workspace = "lease-orca";

/** Name the build of the stand-in. */
const build = "1.4.310";

/** Name the running process of the stand-in. */
const runtimeId = "91fb68dd";

/** Expect this identity from a sound Orca. */
const host: HostIdentity = {
  adapter: "orca",
  build,
  instance: runtimeId,
  profile: "isolated",
};

/** Name the operation of every check. */
const operationId = "OP-orca-1";

/** Name the page of the check in the controlled browser. */
const ownPage = "page-3";

/** Give the checks that wait for a marker more than the 15 seconds that they may wait. */
const patient = {
  timeout: 30_000,
};

/** Keep nothing of the opened page. */
function saveNothing() {
  return Effect.void;
}

const unsaved: CheckOperation = {
  operationId,
  opened: saveNothing,
};

/** Print an answer of Orca with a result. */
function printed(result: unknown, exitCode = 0, instance = runtimeId): OrcaAnswer {
  return {
    exitCode,
    stdout: JSON.stringify({
      id: "a",
      ok: true,
      result,
      _meta: {
        runtimeId: instance,
      },
    }),
  };
}

/** Print a refusal of Orca. */
function printedError(code: string, exitCode = 1): OrcaAnswer {
  return {
    exitCode,
    stdout: JSON.stringify({
      id: "a",
      ok: false,
      error: {
        code,
        message: "Refused",
      },
      _meta: {
        runtimeId,
      },
    }),
  };
}

/** Change what `status` says. An omitted key keeps the sound answer. */
type StatusChanges = {
  /** Name the kind of the target. */
  readonly kind?: string;

  /** Name the state of the runtime. */
  readonly state?: string;

  /** Say whether the runtime can be reached. */
  readonly reachable?: boolean;

  /** Name the build, or null. */
  readonly appVersion?: string | null;
};

/** Print the answer of `status`. */
function printedStatus(changes: StatusChanges = {}) {
  const { kind = "local", state = "ready", reachable = true, appVersion = build } = changes;

  return printed({
    target: {
      kind,
    },
    app: {
      running: true,
      pid: 54_707,
    },
    runtime: {
      state,
      reachable,
      connectionState: "connected",
      runtimeId,
      appVersion,
    },
  });
}

/** Stand for a value that a command form leaves open. */
const open = null;

/** Describe the arguments of one command. */
type Form = readonly (string | null)[];

/** End a command about a page. */
const onPage: Form = ["--page", open, "--worktree", selector];

/** Read the open values of a command, or nothing if it has another form. */
function valuesOf(args: readonly string[], form: Form) {
  /** The argument is the literal one, or the form leaves it open. */
  function fits(part: string | null, index: number) {
    return part === open || part === args[index];
  }

  /** Keep the argument of an open place. */
  function isOpen(_argument: string, index: number) {
    return form[index] === open;
  }

  const isOfForm = args.length === form.length && form.every(fits);

  return isOfForm ? args.filter(isOpen) : undefined;
}

/** Keep what the stand-in knows beside the controlled browser. */
type StandIn = {
  /** Supply the browser that does the work. */
  readonly browser: ControlledBrowser;

  /** Supply the directory in which pictures are left. */
  readonly captureRoot: string;

  /** Hold the label of each profile by its ID. */
  readonly profiles: Map<string, string>;

  /** Hold the target of each opened page by its ID. */
  readonly targets: Map<string, PageTarget>;

  /** Map the printed handles of the last snapshot to those of the controlled browser. */
  readonly handles: Map<string, string>;
};

/** Say in the words of Orca why the controlled browser failed. */
function wordOf({ browser }: StandIn, reason: BrowserFailure["reason"], page: string) {
  switch (reason) {
    case "lost":
      // A page that is still there was lost with its host.
      return browser.pages().includes(page) ? "runtime_unavailable" : "browser_tab_not_found";
    case "stale":
      return "browser_stale_ref";
    case "unavailable":
      return "runtime_unavailable";
    default:
      return "invalid_argument";
  }
}

/** Print what the controlled browser answered. A lost answer is a command without any. */
function relay<A>(
  stand: StandIn,
  page: string,
  call: Effect.Effect<A, BrowserFailure>,
  print: (answer: A) => OrcaAnswer,
) {
  /** Fail the command, or print the refusal. */
  function refuse({ reason }: BrowserFailure) {
    if (reason === "uncertain") {
      return Effect.fail(uncertain);
    }

    return Effect.succeed(printedError(wordOf(stand, reason, page)));
  }

  return call.pipe(Effect.map(print), Effect.catch(refuse));
}

/** Run a call on an opened page. A page that left its place is not found. */
function onOwnPage(
  stand: StandIn,
  page: string,
  work: (target: PageTarget) => ReturnType<OrcaCommand>,
): ReturnType<OrcaCommand> {
  const target = stand.targets.get(page);

  const isThere = target !== undefined && stand.browser.pages().includes(page);

  return isThere ? work(target) : Effect.succeed(printedError("browser_tab_not_found"));
}

/** Answer `tab profile create`. */
function createProfile({ profiles }: StandIn, label: string) {
  const id = `profile-${profiles.size + 1}`;

  profiles.set(id, label);

  return Effect.succeed(
    printed({
      profile: {
        id,
        scope: "isolated",
        partition: "persist:x",
        label,
        source: null,
      },
    }),
  );
}

/** Answer `tab create` by opening a page of the controlled browser. */
function createTab(stand: StandIn, address: string, profile: string) {
  /** Remember the target and print its ID. */
  function print(target: PageTarget) {
    stand.targets.set(target.page, target);

    return printed({
      browserPageId: target.page,
    });
  }

  const label = stand.profiles.get(profile) ?? "";

  return relay(stand, "", stand.browser.adapter.open(label, address), print);
}

/** Print the list of tabs with one tab of somebody else and the given rows. */
function printedTabs(rows: readonly unknown[]) {
  return printed({
    tabs: [
      {
        browserPageId: "personal",
        profileId: "default",
        url: "about:blank",
      },
      ...rows,
    ],
  });
}

/** Answer `tab list` with what is in the place of each opened page. */
function listTabs(stand: StandIn) {
  const [profileId] = stand.profiles.keys();

  const [opened] = stand.targets.values();

  if (opened === undefined) {
    return Effect.succeed(printedTabs([]));
  }

  /** Print the row of the page that is there now. */
  function print({ target }: Effect.Success<ReturnType<BrowserAdapter["state"]>>) {
    return printedTabs([
      {
        browserPageId: target.page,
        profileId,
        url: target.address,
      },
    ]);
  }

  /** A closed page has no row, and a lost host has no answer. */
  function refuse({ reason }: BrowserFailure) {
    const isClosed = !stand.browser.pages().includes(ownPage) && reason === "lost";

    return Effect.succeed(isClosed ? printedTabs([]) : printedError("runtime_unavailable"));
  }

  return stand.browser.adapter.state(opened).pipe(Effect.map(print), Effect.catch(refuse));
}

/** Print one element as the lines of a snapshot. An element with an empty text has no handle. */
function printedElement({ role, name, text, value }: Element, handle: string) {
  const head = `- ${role} ${JSON.stringify(name)}`;

  if (value !== undefined) {
    return `${head} [ref=${handle}]${value === "" ? "" : `: ${value}`}`;
  }

  if (text === "") {
    return head;
  }

  const child = text === name ? "" : `\n  - StaticText ${JSON.stringify(text)}`;

  return `${head} [ref=${handle}]${child}`;
}

/** Answer `snapshot` in the text form with the list of handles. */
function takeSnapshot(stand: StandIn, page: string) {
  /** Number the elements from 1 and remember their true handles. */
  function print(elements: readonly Element[]) {
    const refs: Record<string, unknown> = {};

    const rows: string[] = [];

    stand.handles.clear();

    for (const [index, element] of elements.entries()) {
      const handle = `e${index + 1}`;

      stand.handles.set(`@${handle}`, element.ref);

      refs[handle] = {
        name: element.name,
        role: element.role,
      };

      rows.push(printedElement(element, handle));
    }

    return printed({
      refs,
      snapshot: rows.length === 0 ? "(empty page)" : rows.join("\n"),
      browserPageId: page,
    });
  }

  /** Read the page. */
  function read(target: PageTarget) {
    return relay(stand, page, stand.browser.adapter.read(target), print);
  }

  return onOwnPage(stand, page, read);
}

/** Answer `click` and `fill`. */
function actOnElement(
  stand: StandIn,
  page: string,
  element: string,
  step: Parameters<BrowserAdapter["act"]>[2],
) {
  /** Print the receipt of the action. */
  function print() {
    return printed({
      browserPageId: page,
    });
  }

  /** Act under the true handle. */
  function act(target: PageTarget) {
    const ref = stand.handles.get(element) ?? "";

    return relay(stand, page, stand.browser.adapter.act(target, ref, step), print);
  }

  return onOwnPage(stand, page, act);
}

/** Answer `screenshot` with a path in another directory, as only its last segment counts. */
function takeScreenshot(stand: StandIn, page: string) {
  /** Photograph the page and leave the file in the capture root. */
  function photograph(target: PageTarget) {
    return Effect.gen(
      /** Copy the picture of the controlled browser. */
      function* copyPicture() {
        const { place, claim } = yield* Effect.orDie(stand.browser.adapter.capture(target));

        /** Copy the file under the name of the answer. */
        function copy() {
          return copyFile(join(place.directory, claim.path), join(stand.captureRoot, "shot.png"));
        }

        yield* Effect.promise(copy);

        return printed({
          format: "png",
          path: "/tmp/orca-browser-screenshots/shot.png",
        });
      },
    );
  }

  return onOwnPage(stand, page, photograph);
}

/** Answer `tab close`. */
function closeTab(stand: StandIn, page: string) {
  /** Report a page that was closed now, or one that nobody has. */
  function print(closed: "closed" | "gone") {
    if (closed === "gone") {
      return printedError("browser_tab_not_found");
    }

    return printed({
      closed: true,
    });
  }

  const target = stand.targets.get(page);

  if (target === undefined) {
    return Effect.succeed(printedError("browser_tab_not_found"));
  }

  return relay(stand, page, stand.browser.adapter.close(target), print);
}

/** Answer `tab profile delete`. */
function deleteProfile({ profiles }: StandIn, profileId: string) {
  const deleted = profiles.delete(profileId);

  return Effect.succeed(
    printed({
      deleted,
      profileId,
    }),
  );
}

/** One command that the stand-in knows. */
type Route = {
  /** Describe the arguments. */
  readonly form: Form;

  /** Answer with the open values. */
  readonly answer: (stand: StandIn, values: readonly string[]) => ReturnType<OrcaCommand>;
};

const routes: readonly Route[] = [
  {
    form: ["status", "--json"],
    answer:
      /** Say who runs. */
      function answerStatus() {
        return Effect.succeed(printedStatus());
      },
  },
  {
    form: ["tab", "profile", "create", "--label", open, "--scope", "isolated", "--json"],
    answer:
      /** Create a profile. */
      function answerProfile(stand, [label = ""]) {
        return createProfile(stand, label);
      },
  },
  {
    form: ["tab", "create", "--url", open, "--worktree", selector, "--profile", open, "--json"],
    answer:
      /** Open a page. */
      function answerCreate(stand, [address = "", profile = ""]) {
        return createTab(stand, address, profile);
      },
  },
  {
    form: ["tab", "list", "--worktree", selector, "--json"],
    answer:
      /** List the tabs. */
      function answerList(stand) {
        return listTabs(stand);
      },
  },
  {
    form: ["exec", "--command", "frame #candidate", ...onPage, "--json"],
    answer:
      /** Enter the frame. */
      function answerFrame(stand, [page = ""]) {
        /** Say which frame was entered. */
        function enter() {
          return Effect.succeed(
            printed({
              frame: "candidate",
            }),
          );
        }

        // A detached host is reported by the snapshot, so that the controlled read counts it.
        return onOwnPage(stand, page, enter);
      },
  },
  {
    form: ["snapshot", ...onPage, "--json"],
    answer:
      /** Read the page. */
      function answerSnapshot(stand, [page = ""]) {
        return takeSnapshot(stand, page);
      },
  },
  {
    form: ["click", "--element", open, ...onPage, "--expect-url", open, "--json"],
    answer:
      /** Click. */
      function answerClick(stand, [element = "", page = ""]) {
        return actOnElement(stand, page, element, {
          action: "click",
        });
      },
  },
  {
    form: ["fill", "--element", open, open, ...onPage, "--expect-url", open, "--json"],
    answer:
      /** Enter a text, which must come as one argument. */
      function answerFill(stand, [element = "", input = "", page = ""]) {
        if (!input.startsWith("--value=")) {
          return Effect.die(Error("The value is not one argument"));
        }

        return actOnElement(stand, page, element, {
          action: "fill",
          value: input.slice("--value=".length),
        });
      },
  },
  {
    form: ["screenshot", ...onPage, "--json"],
    answer:
      /** Take a picture. */
      function answerScreenshot(stand, [page = ""]) {
        return takeScreenshot(stand, page);
      },
  },
  {
    form: ["tab", "close", ...onPage, "--json"],
    answer:
      /** Close the page. */
      function answerClose(stand, [page = ""]) {
        return closeTab(stand, page);
      },
  },
  {
    form: ["tab", "profile", "delete", "--profile", open, "--json"],
    answer:
      /** Delete the profile. */
      function answerDelete(stand, [profile = ""]) {
        return deleteProfile(stand, profile);
      },
  },
];

/** Answer one command strictly. Another form is a defect of the product or of this test. */
function dispatch(stand: StandIn, args: readonly string[]): ReturnType<OrcaCommand> {
  for (const { form, answer } of routes) {
    const values = valuesOf(args, form);

    if (values !== undefined) {
      return answer(stand, values);
    }
  }

  return Effect.die(Error(`Unknown command: ${args.join(" ")}`));
}

/** Create an empty canonical directory. */
async function createDirectory() {
  return realpath(await mkdtemp(join(tmpdir(), "tessera-orca-")));
}

/** Remove a directory with its files. */
function removeDirectory(path: string) {
  /** Remove even a directory with files. */
  function remove() {
    return rm(path, {
      recursive: true,
      force: true,
    });
  }

  return Effect.promise(remove);
}

/** Hold a temporary directory for the life of the surrounding scope. */
const temporary = Effect.acquireRelease(Effect.promise(createDirectory), removeDirectory);

/** Open the adapter over the stand-in, a controlled browser and a gate. */
const openScene = Effect.fn(
  /** Everything closes with the scope of the test. */
  function* openOrcaScene() {
    const site = yield* demoSite();

    const gate = yield* openGate(site.origin);

    const browser = yield* controlledBrowser();

    const captureRoot = yield* temporary;

    const stand: StandIn = {
      browser,
      captureRoot,
      profiles: new Map(),
      targets: new Map(),
      handles: new Map(),
    };

    const commands: (readonly string[])[] = [];

    /** Record each command before it is answered. */
    function command(args: readonly string[]) {
      commands.push(args);

      return dispatch(stand, args);
    }

    const adapter = orcaBrowser({
      command,
      worktree,
      workspace,
      captureRoot,
    });

    return {
      adapter,
      gate,
      browser,
      stand,
      commands,
    };
  },
);

/** Copy the arguments that the closed list never has. */
function forbiddenIn(commands: readonly (readonly string[])[]) {
  const forbidden = ["eval", "--environment", "--pairing-code", "--if-changed", "--headless"];

  /** The argument is one of them. */
  function isForbidden(argument: string) {
    return forbidden.includes(argument);
  }

  return commands.flat().filter(isForbidden);
}

/** Copy what happened to a page that the check did not open. */
function foreignEvents({ events }: ControlledBrowser) {
  /** Another page was reached. */
  function isForeign({ page }: PageEvent) {
    return page !== ownPage;
  }

  return events().filter(isForeign);
}

describe(
  "the shared cases on Orca",
  /** Check that the runner decides the common table with the adapter of Orca. */
  function describeCases() {
    it.live.each(browserCases)(
      "decides $name",
      /** The outcome matches, nothing foreign is reached and no profile stays without cause. */
      function decidesCase(row: BrowserCase) {
        return Effect.scoped(
          Effect.gen(
            /** Switch the faults on, then run the check. */
            function* runCase() {
              const { adapter, gate, browser, stand, commands } = yield* openScene();

              row.prepare(browser.faults);

              const outcome = yield* runCheck(adapter, gate, row.check, unsaved);

              expect(outcome).toStrictEqual({
                ...row.expected,
                host,
              });
              expect(foreignEvents(browser)).toStrictEqual([]);
              expect(browser.pages()).toContain(browser.unrelated);
              expect(browser.pages()).toContain(browser.decoy);
              expect([...stand.profiles.values()]).toStrictEqual(
                row.expected.cleanup === "closed" ? [] : [operationId],
              );
              expect(forbiddenIn(commands)).toStrictEqual([]);
            },
          ),
        );
      },
      patient,
    );

    it.live(
      "sends the closed list of commands for a passing check with a picture",
      /** The whole list is compared in its order. */
      function sendsClosedList() {
        return Effect.scoped(
          Effect.gen(
            /** Run the passing case with a picture. */
            function* runPassing() {
              const { adapter, gate, commands } = yield* openScene();

              const [passing] = browserCases;

              if (passing === undefined) {
                return yield* Effect.die(Error("The shared table is empty"));
              }

              const check: BrowserCheck = {
                ...passing.check,
                capture: true,
              };

              const outcome = yield* runCheck(adapter, gate, check, unsaved);

              const address = `${gate.shell}/`;
              const page = ["--page", ownPage, "--worktree", selector];
              const status = ["status", "--json"];
              const list = ["tab", "list", "--worktree", selector, "--json"];
              const read = [
                ["exec", "--command", "frame #candidate", ...page, "--json"],
                ["snapshot", ...page, "--json"],
              ];
              const expected = [
                status,
                status,
                [
                  "tab",
                  "profile",
                  "create",
                  "--label",
                  operationId,
                  "--scope",
                  "isolated",
                  "--json",
                ],
                [
                  "tab",
                  "create",
                  "--url",
                  address,
                  "--worktree",
                  selector,
                  "--profile",
                  "profile-1",
                  "--json",
                ],
                list,
                ...read,
                list,
                ...read,
                ["click", "--element", "@e2", ...page, "--expect-url", address, "--json"],
                list,
                list,
                ...read,
                [
                  "fill",
                  "--element",
                  "@e4",
                  "--value=hello",
                  ...page,
                  "--expect-url",
                  address,
                  "--json",
                ],
                list,
                ...read,
                list,
                list,
                ["screenshot", ...page, "--json"],
                list,
                ["tab", "close", ...page, "--json"],
                ["tab", "profile", "delete", "--profile", "profile-1", "--json"],
              ];

              expect(commands).toStrictEqual(expected);
              expect(outcome.status).toBe("passed");
              expect(outcome.capture?.claim.path).toBe("shot.png");
            },
          ),
        );
      },
      patient,
    );
  },
);

/** The fixed reply to one command, or none at all. */
type Reply =
  /** Orca answers. */
  | OrcaAnswer
  /** The command fails without an answer. */
  | "no answer";

/** Answer each command, named by its words before the first option, with one fixed reply. */
function fixedOrca(replies: Readonly<Record<string, Reply>>, captureRoot = "/nowhere") {
  const commands: (readonly string[])[] = [];

  /** Record the command and reply. An unplanned command is a defect. */
  function command(args: readonly string[]): ReturnType<OrcaCommand> {
    commands.push(args);

    const reply = replies[nameOf(args)];

    if (reply === undefined) {
      return Effect.die(Error(`Unplanned command: ${args.join(" ")}`));
    }

    return reply === "no answer" ? Effect.fail(uncertain) : Effect.succeed(reply);
  }

  const adapter = orcaBrowser({
    command,
    worktree,
    workspace,
    captureRoot,
  });

  return {
    adapter,
    commands,
  };
}

/** Read the words of a command before its first option. */
function nameOf(args: readonly string[]) {
  /** The argument is an option. */
  function isOption(argument: string) {
    return argument.startsWith("--");
  }

  return args.slice(0, args.findIndex(isOption)).join(" ");
}

/** What a call of the adapter gave. */
type Outcome =
  /** The call succeeded. */
  | {
      /** Supply the answer. */
      readonly answered: unknown;
    }
  /** The call failed. */
  | {
      /** Supply the cause. */
      readonly failed: BrowserFailure["reason"];
    };

/** Turn the result of a call into a value that compares as a whole. */
function outcomeOf<A>(call: Effect.Effect<A, BrowserFailure>): Effect.Effect<Outcome> {
  /** Keep the cause. */
  function failed({ reason }: BrowserFailure): Outcome {
    return {
      failed: reason,
    };
  }

  /** Keep the answer. */
  function answered(answer: A): Outcome {
    return {
      answered: answer,
    };
  }

  return call.pipe(
    Effect.match({
      onFailure: failed,
      onSuccess: answered,
    }),
  );
}

/** Name the page of the fixed cases. */
const fixedTarget: PageTarget = {
  identity: host,
  page: "85014f20/2c19c269",
  address: "http://t55.localhost:50265/",
};

/** End a command about the fixed page. */
const fixedPage = ["--page", "2c19c269", "--worktree", selector];

/** Reply to a sound creation of a profile with this scope. */
function createdProfile(scope: string) {
  return printed({
    profile: {
      id: "85014f20",
      scope,
      partition: "persist:x",
      label: operationId,
      source: null,
    },
  });
}

const createdTab = printed({
  browserPageId: "2c19c269",
});

const deletedProfile = printed({
  deleted: true,
  profileId: "85014f20",
});

describe(
  "the identification of Orca",
  /** Check which answers of `status` name a usable host. */
  function describeIdentify() {
    it.live.each([
      {
        input: "a sound answer",
        reply: printedStatus(),
        expected: {
          answered: host,
        },
      },
      {
        input: "a target that is not local",
        reply: printedStatus({
          kind: "environment",
        }),
        expected: {
          failed: "unavailable",
        },
      },
      {
        input: "a runtime that is not ready",
        reply: printedStatus({
          state: "stale_bootstrap",
        }),
        expected: {
          failed: "unavailable",
        },
      },
      {
        input: "a runtime that is not reachable",
        reply: printedStatus({
          reachable: false,
        }),
        expected: {
          failed: "unavailable",
        },
      },
      {
        input: "no build",
        reply: printedStatus({
          appVersion: null,
        }),
        expected: {
          failed: "unavailable",
        },
      },
      {
        input: "no answer",
        reply: "no answer",
        expected: {
          failed: "unavailable",
        },
      },
      {
        input: "an answer that is no JSON",
        reply: {
          exitCode: 0,
          stdout: "Orca",
        },
        expected: {
          failed: "unavailable",
        },
      },
    ] as const)(
      "decides $input",
      /** Only `status` is sent. */
      function decidesStatus({ reply, expected }) {
        return Effect.gen(
          /** Identify once. */
          function* identifyOnce() {
            const { adapter, commands } = fixedOrca({
              status: reply,
            });

            const outcome = yield* outcomeOf(adapter.identify);

            expect(outcome).toStrictEqual(expected);
            expect(commands).toStrictEqual([["status", "--json"]]);
          },
        );
      },
    );
  },
);

describe(
  "the opening of a page",
  /** Check what becomes of the new profile. */
  function describeOpen() {
    it.live.each([
      {
        input: "a shared profile",
        replies: {
          "tab profile create": createdProfile("default"),
        },
        reason: "isolation",
        sent: ["status", "tab profile create", "tab profile delete"],
      },
      {
        input: "a refused page as invalid",
        replies: {
          "tab create": printedError("invalid_argument"),
        },
        reason: "refused",
        sent: ["status", "tab profile create", "tab create", "tab profile delete"],
      },
      {
        input: "a refused page for an unknown worktree",
        replies: {
          "tab create": printedError("selector_not_found"),
        },
        reason: "refused",
        sent: ["status", "tab profile create", "tab create", "tab profile delete"],
      },
      {
        input: "a runtime that went away before the page",
        replies: {
          "tab create": printedError("runtime_unavailable"),
        },
        reason: "unavailable",
        sent: ["status", "tab profile create", "tab create", "tab profile delete"],
      },
      {
        input: "an unknown refusal of the page",
        replies: {
          "tab create": printedError("something_new"),
        },
        reason: "uncertain",
        sent: ["status", "tab profile create", "tab create"],
      },
      {
        input: "a lost answer for the profile",
        replies: {
          "tab profile create": "no answer",
        },
        reason: "uncertain",
        sent: ["status", "tab profile create"],
      },
      {
        input: "a lost answer for the page",
        replies: {
          "tab create": "no answer",
        },
        reason: "uncertain",
        sent: ["status", "tab profile create", "tab create"],
      },
    ] as const)(
      "decides $input",
      /** The profile is deleted only when Orca certainly opened nothing in it. */
      function decidesOpen({ replies, reason, sent }) {
        return Effect.gen(
          /** Open once. */
          function* openOnce() {
            const { adapter, commands } = fixedOrca({
              status: printedStatus(),
              "tab profile create": createdProfile("isolated"),
              "tab create": createdTab,
              "tab profile delete": deletedProfile,
              ...replies,
            });

            const outcome = yield* outcomeOf(adapter.open(operationId, fixedTarget.address));

            expect(outcome).toStrictEqual({
              failed: reason,
            });
            expect(commands.map(nameOf)).toStrictEqual(sent);
          },
        );
      },
    );

    it.live(
      "gives the normalized address",
      /** Orca answers with this form, so the runner can compare it. */
      function normalizesAddress() {
        return Effect.gen(
          /** Open an address with a space and a letter outside of ASCII. */
          function* openOnce() {
            const { adapter } = fixedOrca({
              status: printedStatus(),
              "tab profile create": createdProfile("isolated"),
              "tab create": createdTab,
            });

            const outcome = yield* outcomeOf(
              adapter.open(operationId, "http://t55.localhost:50265/a b?q=ü"),
            );

            expect(outcome).toStrictEqual({
              answered: {
                ...fixedTarget,
                address: "http://t55.localhost:50265/a%20b?q=%C3%BC",
              },
            });
          },
        );
      },
    );
  },
);

/** One call about the fixed page. */
type PageCall = {
  /** Name the call in the expectations. */
  readonly name: string;

  /** Name the command that the reply under test answers. */
  readonly command: string;

  /** List the commands up to and including that one. */
  readonly sent: readonly string[];

  /** Perform the call. */
  readonly run: (
    adapter: BrowserAdapter,
    target: PageTarget,
  ) => Effect.Effect<unknown, BrowserFailure>;
};

const pageCalls: readonly PageCall[] = [
  {
    name: "state",
    command: "tab list",
    sent: ["tab list"],
    run:
      /** Read the state. */
      function readState(adapter, target) {
        return adapter.state(target);
      },
  },
  {
    name: "frame",
    command: "exec",
    sent: ["exec"],
    run:
      /** Read the page, with the reply on the first command. */
      function readFrame(adapter, target) {
        return adapter.read(target);
      },
  },
  {
    name: "read",
    command: "snapshot",
    sent: ["exec", "snapshot"],
    run:
      /** Read the page. */
      function readPage(adapter, target) {
        return adapter.read(target);
      },
  },
  {
    name: "click",
    command: "click",
    sent: ["click"],
    run:
      /** Click. */
      function clickElement(adapter, target) {
        return adapter.act(target, "e2", {
          action: "click",
        });
      },
  },
  {
    name: "fill",
    command: "fill",
    sent: ["fill"],
    run:
      /** Enter a text. */
      function fillElement(adapter, target) {
        return adapter.act(target, "e3", {
          action: "fill",
          value: "hello",
        });
      },
  },
  {
    name: "capture",
    command: "screenshot",
    sent: ["screenshot"],
    run:
      /** Take a picture. */
      function takePagePicture(adapter, target) {
        return adapter.capture(target);
      },
  },
  {
    name: "close",
    command: "tab close",
    sent: ["tab close"],
    run:
      /** Close the page. */
      function closePage(adapter, target) {
        return adapter.close(target);
      },
  },
];

/** Expect the same cause from every call that only reads or acts. */
function everywhere(reason: BrowserFailure["reason"]): Readonly<Record<string, Outcome>> {
  const outcome: Outcome = {
    failed: reason,
  };

  return {
    state: outcome,
    frame: outcome,
    read: outcome,
    click: outcome,
    fill: outcome,
    capture: outcome,
  };
}

/** Expect one cause from readings and `uncertain` from everything with an effect. */
const unreadable: Readonly<Record<string, Outcome>> = {
  ...everywhere("lost"),
  click: {
    failed: "uncertain",
  },
  fill: {
    failed: "uncertain",
  },
  close: {
    failed: "uncertain",
  },
};

/** One reply and what each call makes of it. */
type WordRow = {
  /** Name the reply. */
  readonly input: string;

  /** Supply the reply. */
  readonly reply: Reply;

  /** Supply the outcome of each call that the contract decides. */
  readonly expected: Readonly<Record<string, Outcome>>;
};

const words: readonly WordRow[] = [
  {
    input: "runtime_unavailable",
    reply: printedError("runtime_unavailable"),
    expected: {
      ...everywhere("lost"),
      close: {
        failed: "lost",
      },
    },
  },
  {
    input: "browser_tab_not_found",
    reply: printedError("browser_tab_not_found"),
    expected: {
      ...everywhere("lost"),
      close: {
        answered: "gone",
      },
    },
  },
  {
    input: "browser_stale_ref",
    reply: printedError("browser_stale_ref"),
    expected: everywhere("stale"),
  },
  {
    input: "browser_expected_url_mismatch",
    reply: printedError("browser_expected_url_mismatch"),
    expected: everywhere("moved"),
  },
  {
    input: "selector_not_found with the exit code 0",
    reply: printedError("selector_not_found", 0),
    expected: everywhere("refused"),
  },
  {
    input: "invalid_argument",
    reply: printedError("invalid_argument"),
    expected: everywhere("refused"),
  },
  {
    input: "another word",
    reply: printedError("something_new"),
    expected: unreadable,
  },
  {
    input: "an answer that is no JSON",
    reply: {
      exitCode: 0,
      stdout: "{",
    },
    expected: unreadable,
  },
  {
    input: "an answer of another shape",
    reply: {
      exitCode: 0,
      stdout: "{}",
    },
    expected: unreadable,
  },
  {
    input: "no answer",
    reply: "no answer",
    expected: unreadable,
  },
];

/** Perform one call against the reply and note what was sent. */
function replyTo({ command, run }: PageCall, reply: Reply) {
  const { adapter, commands } = fixedOrca({
    exec: printed({
      frame: "candidate",
    }),
    "tab profile delete": deletedProfile,
    [command]: reply,
  });

  /** Read the names after the call. */
  function note(outcome: Outcome) {
    return {
      outcome,
      sent: commands.map(nameOf),
    };
  }

  return outcomeOf(run(adapter, fixedTarget)).pipe(Effect.map(note));
}

/** Print the tab list with one row. */
function oneRow(browserPageId: string, profileId: string | null) {
  return printed(
    {
      tabs: [
        {
          browserPageId,
          profileId,
          url: "http://t55.localhost:50265/",
        },
      ],
    },
    0,
    "0000beef",
  );
}

/** Expect the state of a page as the second process reports it. */
function seenState(page: string): Outcome {
  return {
    answered: {
      target: {
        identity: {
          ...host,
          build: "1.0.0",
          instance: "0000beef",
        },
        page,
        address: "http://t55.localhost:50265/",
      },
      generation: "unknown",
      focused: null,
    },
  };
}

describe(
  "the page of a check",
  /** Check the state, the actions and the error words. */
  function describePage() {
    it.live.each(words)(
      "decides $input",
      /** Each call is compared with its whole list of commands, so nothing is repeated. */
      function decidesWord({ reply, expected }: WordRow) {
        return Effect.gen(
          /** Run every decided call against the reply. */
          function* runCalls() {
            const results: Record<string, unknown> = {};

            const wanted: Record<string, unknown> = {};

            for (const call of pageCalls) {
              const outcome = expected[call.name];

              if (outcome === undefined) {
                continue;
              }

              const isGone = "answered" in outcome;

              results[call.name] = yield* replyTo(call, reply);

              wanted[call.name] = {
                outcome,
                sent: isGone ? [...call.sent, "tab profile delete"] : call.sent,
              };
            }

            expect(results).toStrictEqual(wanted);
          },
        );
      },
    );

    it.live.each([
      {
        input: "its own page",
        reply: oneRow("2c19c269", "85014f20"),
        expected: seenState("85014f20/2c19c269"),
      },
      {
        input: "another page in its profile",
        reply: oneRow("other", "85014f20"),
        expected: seenState("85014f20/other"),
      },
      {
        input: "no row of its profile",
        reply: oneRow("2c19c269", "default"),
        expected: {
          failed: "lost",
        },
      },
      {
        input: "a closed page without a profile",
        reply: oneRow("2c19c269", null),
        expected: {
          failed: "lost",
        },
      },
    ] as const)(
      "reads the state of $input",
      /** The instance comes from the answer and the build from the target. */
      function readsState({ reply, expected }) {
        return Effect.gen(
          /** Read once with a target of an older process. */
          function* readOnce() {
            const { adapter, commands } = fixedOrca({
              "tab list": reply,
            });

            const target: PageTarget = {
              ...fixedTarget,
              identity: {
                ...host,
                build: "1.0.0",
              },
            };

            const outcome = yield* outcomeOf(adapter.state(target));

            expect(outcome).toStrictEqual(expected);
            expect(commands).toStrictEqual([["tab", "list", "--worktree", selector, "--json"]]);
          },
        );
      },
    );

    it.live(
      "sends nothing for an empty handle",
      /** No element can be named. */
      function refusesEmptyHandle() {
        return Effect.gen(
          /** Click without a handle. */
          function* clickNothing() {
            const { adapter, commands } = fixedOrca({});

            const outcome = yield* outcomeOf(
              adapter.act(fixedTarget, "", {
                action: "click",
              }),
            );

            expect(outcome).toStrictEqual({
              failed: "refused",
            });
            expect(commands).toStrictEqual([]);
          },
        );
      },
    );

    it.live.each(["--flag", '$HOME `id` "q"', ""])(
      "sends the text %j as one argument",
      /** Nothing reads the text as an option or a command. */
      function sendsText(text) {
        return Effect.gen(
          /** Enter the text once. */
          function* fillOnce() {
            const { adapter, commands } = fixedOrca({
              fill: printed({
                filled: "@e3",
              }),
            });

            yield* adapter.act(fixedTarget, "e3", {
              action: "fill",
              value: text,
            });

            expect(commands).toStrictEqual([
              [
                "fill",
                "--element",
                "@e3",
                `--value=${text}`,
                ...fixedPage,
                "--expect-url",
                fixedTarget.address,
                "--json",
              ],
            ]);
          },
        );
      },
    );

    it.live.each(["page-3", "", "a/b/c", "/2c19c269", "85014f20/"])(
      "sends nothing for the page %j",
      /** A page ID of another form belongs to no page of this adapter. */
      function refusesForm(page) {
        return Effect.gen(
          /** Run every call with this page. */
          function* runCalls() {
            const { adapter, commands } = fixedOrca({});

            const target: PageTarget = {
              ...fixedTarget,
              page,
            };

            /** Run one call with the other page. */
            function runCall({ run }: PageCall) {
              return outcomeOf(run(adapter, target));
            }

            const outcomes = yield* Effect.forEach(pageCalls, runCall);

            const stale: Outcome = {
              failed: "stale",
            };

            expect(outcomes).toStrictEqual([stale, stale, stale, stale, stale, stale, stale]);
            expect(commands).toStrictEqual([]);
          },
        );
      },
    );
  },
);

/** Build a file with the structure of a PNG and exactly this length. */
function pictureOf(size: number) {
  /** Build a chunk without a true checksum, which no reader checks. */
  function chunk(type: string, length: number) {
    const bytes = Buffer.alloc(length + 12);

    bytes.writeUInt32BE(length);

    bytes.write(type, 4, "latin1");

    return bytes;
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", 13),
    // The signature and the three chunk frames take 57 bytes.
    chunk("IDAT", size - 57),
    chunk("IEND", 0),
  ]);
}

/** Lay out the files around a capture root. */
async function writePictures(base: string) {
  const root = join(base, "captures");

  await mkdir(root);

  await writeFile(join(root, "small.png"), pictureOf(100));

  await writeFile(join(root, "limit.png"), pictureOf(5_242_880));

  await writeFile(join(root, "large.png"), pictureOf(5_242_881));

  await writeFile(join(base, "outside.png"), pictureOf(100));

  await symlink(join(base, "outside.png"), join(root, "link.png"));

  return root;
}

/** Take a picture while Orca names this file. */
const captureNamed = Effect.fn(
  /** The root holds the prepared files. */
  function* captureFile(path: string) {
    const base = yield* temporary;

    /** Write the files. */
    function write() {
      return writePictures(base);
    }

    const root = yield* Effect.promise(write);

    const { adapter, commands } = fixedOrca(
      {
        screenshot: printed({
          format: "png",
          path: path.replace("BASE", base),
        }),
      },
      root,
    );

    const outcome = yield* outcomeOf(adapter.capture(fixedTarget));

    return {
      root,
      adapter,
      commands,
      outcome,
    };
  },
);

describe(
  "the picture of Orca",
  /** Check that only a sound file below the capture root is claimed. */
  function describeCapture() {
    it.live.each([
      {
        input: "a file in another directory of the answer",
        path: "/tmp/orca-browser-screenshots/small.png",
        name: "small.png",
        size: 100,
      },
      {
        input: "a file of exactly 5 MiB",
        path: "BASE/captures/limit.png",
        name: "limit.png",
        size: 5_242_880,
      },
    ])(
      "claims $input",
      /** The claim matches the file, and the output reader gives its bytes. */
      function claimsFile({ path, name, size }) {
        return Effect.scoped(
          Effect.gen(
            /** Take the picture and read it back. */
            function* takePicture() {
              const { root, commands, outcome } = yield* captureNamed(path);

              const place = {
                directory: root,
                workspace,
              };
              const claim = {
                path: name,
                size,
                digest: sha256(pictureOf(size)),
                type: "image/png",
              };

              const read = yield* orcaOutputs.implementation.read(place, claim);

              expect(outcome).toStrictEqual({
                answered: {
                  place,
                  claim,
                },
              });
              expect(Buffer.from(read.bytes).equals(pictureOf(size))).toBe(true);
              expect(commands).toStrictEqual([["screenshot", ...fixedPage, "--json"]]);
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "a file outside of the root",
        path: "BASE/outside.png",
      },
      {
        input: "a missing file",
        path: "BASE/captures/missing.png",
      },
      {
        input: "a symbolic link",
        path: "BASE/captures/link.png",
      },
      {
        input: "a file of 5 MiB and one byte",
        path: "BASE/captures/large.png",
      },
    ])(
      "refuses $input",
      /** Nothing is claimed. */
      function refusesFile({ path }) {
        return Effect.scoped(
          Effect.gen(
            /** Take the picture. */
            function* takePicture() {
              const { outcome } = yield* captureNamed(path);

              expect(outcome).toStrictEqual({
                failed: "refused",
              });
            },
          ),
        );
      },
    );
  },
);

/** Print a list with one profile for each label. */
function profileList(...labels: readonly string[]) {
  /** Give the first profile the ID of the fixed page. */
  function profile(label: string, index: number) {
    return {
      id: index === 0 ? "85014f20" : `other-${index}`,
      scope: "isolated",
      partition: "persist:x",
      label,
      source: null,
    };
  }

  return printed({
    profiles: labels.map(profile),
  });
}

/** Print a tab list with one row of the fixed profile for each page. */
function tabList(...pages: readonly string[]) {
  /** Describe one row. */
  function row(browserPageId: string) {
    return {
      browserPageId,
      profileId: "85014f20",
      url: "http://t55.localhost:50265/",
    };
  }

  return printed({
    tabs: pages.map(row),
  });
}

const closedTab = printed({
  closed: true,
});

describe(
  "the search and the close on Orca",
  /** Check what becomes of the page and its profile. */
  function describeCleanup() {
    it.live.each([
      {
        input: "no profile",
        replies: {
          "tab profile list": profileList("Default"),
        },
        expected: {
          answered: null,
        },
        sent: ["status", "tab profile list"],
      },
      {
        input: "no readable list of profiles",
        replies: {
          "tab profile list": "no answer",
        },
        expected: {
          failed: "lost",
        },
        sent: ["status", "tab profile list"],
      },
      {
        input: "two profiles",
        replies: {
          "tab profile list": profileList(operationId, operationId),
        },
        expected: {
          failed: "stale",
        },
        sent: ["status", "tab profile list"],
      },
      {
        input: "a profile without a page",
        replies: {
          "tab list": tabList(),
        },
        expected: {
          answered: null,
        },
        sent: ["status", "tab profile list", "tab list", "tab profile delete"],
      },
      {
        input: "one page",
        replies: {
          "tab list": tabList("2c19c269"),
        },
        expected: {
          answered: fixedTarget,
        },
        sent: ["status", "tab profile list", "tab list"],
      },
      {
        input: "two pages",
        replies: {
          "tab list": tabList("2c19c269", "other"),
        },
        expected: {
          failed: "stale",
        },
        sent: ["status", "tab profile list", "tab list"],
      },
    ] as const)(
      "finds $input",
      /** The result and every command are compared. */
      function findsPage({ replies, expected, sent }) {
        return Effect.gen(
          /** Search once. */
          function* findOnce() {
            const { adapter, commands } = fixedOrca({
              status: printedStatus(),
              "tab profile list": profileList(operationId),
              "tab profile delete": deletedProfile,
              ...replies,
            });

            const outcome = yield* outcomeOf(
              adapter.find({
                operationId,
                address: fixedTarget.address,
              }),
            );

            expect(outcome).toStrictEqual(expected);
            expect(commands.map(nameOf)).toStrictEqual(sent);
          },
        );
      },
    );

    it.live.each([
      {
        input: "an open page",
        replies: {},
        expected: {
          answered: "closed",
        },
        sent: ["tab close", "tab profile delete"],
      },
      {
        input: "a missing page and a missing profile",
        replies: {
          "tab close": printedError("browser_tab_not_found"),
          "tab profile delete": printed(
            {
              deleted: false,
              profileId: "85014f20",
            },
            1,
          ),
        },
        expected: {
          answered: "gone",
        },
        sent: ["tab close", "tab profile delete"],
      },
      {
        input: "a page that was not closed",
        replies: {
          "tab close": printed({
            closed: false,
          }),
        },
        expected: {
          failed: "uncertain",
        },
        sent: ["tab close"],
      },
      {
        input: "a lost answer to the close",
        replies: {
          "tab close": "no answer",
        },
        expected: {
          failed: "uncertain",
        },
        sent: ["tab close"],
      },
      {
        input: "a lost answer to the deletion",
        replies: {
          "tab profile delete": "no answer",
        },
        expected: {
          failed: "uncertain",
        },
        sent: ["tab close", "tab profile delete"],
      },
    ] as const)(
      "closes $input",
      /** A page that may be open keeps its profile. */
      function closesPage({ replies, expected, sent }) {
        return Effect.gen(
          /** Close once. */
          function* closeOnce() {
            const { adapter, commands } = fixedOrca({
              "tab close": closedTab,
              "tab profile delete": deletedProfile,
              ...replies,
            });

            const outcome = yield* outcomeOf(adapter.close(fixedTarget));

            /** Write the whole command of one name. */
            function commandOf(name: string) {
              return name === "tab close"
                ? ["tab", "close", ...fixedPage, "--json"]
                : ["tab", "profile", "delete", "--profile", "85014f20", "--json"];
            }

            expect(outcome).toStrictEqual(expected);
            expect(commands).toStrictEqual(sent.map(commandOf));
          },
        );
      },
    );

    it.live(
      "loses the page and sends nothing more when the host cannot be reached",
      /** Without the host, a missing profile proves nothing. */
      function findsNothingWithoutHost() {
        return Effect.gen(
          /** Search once while `status` reports an ended process. */
          function* findWithoutHost() {
            const unreachable = printed(
              {
                target: {
                  kind: "local",
                },
                runtime: {
                  state: "stale_bootstrap",
                  reachable: false,
                  runtimeId: null,
                },
              },
              0,
              "none",
            );

            const { adapter, commands } = fixedOrca({
              status: unreachable,
            });

            const outcome = yield* outcomeOf(
              adapter.find({
                operationId,
                address: fixedTarget.address,
              }),
            );

            expect(outcome).toStrictEqual({
              failed: "lost",
            });
            expect(commands.map(nameOf)).toStrictEqual(["status"]);
          },
        );
      },
    );
  },
);
