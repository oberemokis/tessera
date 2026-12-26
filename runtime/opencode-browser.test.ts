import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "@effect/vitest";
import { OpenCode } from "@opencode/client";
import { Cause, Effect, Exit, Fiber, Result, Schedule, Schema as S } from "effect";
import { TestClock } from "effect/testing";
import type { BrowserCheck, Element } from "../core/browser.ts";
import { sha256 } from "../digest.ts";
import {
  browserCases,
  controlledBrowser,
  demo,
  demoSite,
  type BrowserCase,
  type ControlledBrowser,
  type PageEvent,
} from "./browser-fixture.ts";
import { openGate, type Gate } from "./browser-gate.ts";
import {
  BrowserFailure,
  runCheck,
  type BrowserAdapter,
  type CheckOperation,
  type HostIdentity,
  type PageTarget,
} from "./browser.ts";
import { createSession, heldService } from "./desktop-fixture.ts";
import { openCodeOutputs } from "./native-output.ts";
import { browserCode } from "./opencode-browser-code.ts";
import {
  openCodeBrowser,
  type BrowserClient,
  type OpenCodeBrowserOptions,
} from "./opencode-browser.ts";

/** Name the session that the desktop shows. */
const sessionID = "ses_desktop";

/** Name the lease of the checks. */
const workspace = "lease-opencode";

/** Describe a desktop with a profile of its own. */
const isolatedDesktop: OpenCodeBrowserOptions["desktop"] = {
  build: "2.6.4",
  profile: "checks",
};

/** Expect this identity from a sound service. */
const host: HostIdentity = {
  adapter: "opencode",
  build: "desktop 2.6.4, service 2.5.1",
  instance: "4711",
  profile: "checks",
};

/** Describe the service as it answers. */
const soundInfo = {
  version: "2.5.1",
  pid: 4711,
  hostname: "127.0.0.1",
};

/** Name the operation of every check. */
const operationId = "OP-opencode-1";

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

/** Copy a value as the service sends it. The result fits whatever type the client declares. */
function wire(value: unknown) {
  return JSON.parse(JSON.stringify(value ?? null));
}

/** Stand for an effect whose answer never arrives. */
class AnswerLost extends Error {}

/** Fail a browser call with the measured word. */
function toolFailure(word: string) {
  return new Error(`[browser.${word}] The call failed.`);
}

/** Say in the words of the desktop why the controlled browser failed. */
function wordOf(reason: BrowserFailure["reason"]) {
  switch (reason) {
    case "lost":
      return "tab_unavailable";
    case "stale":
      return "stale_ref";
    case "unavailable":
      return "not_attached";
    default:
      return "invalid_input";
  }
}

/** Run one call of the controlled browser for the desktop. */
async function controlled<A>(call: Effect.Effect<A, BrowserFailure>): Promise<A> {
  const result = await Effect.runPromise(Effect.result(call));

  if (Result.isSuccess(result)) {
    return result.success;
  }

  const { reason } = result.failure;

  throw reason === "uncertain" ? new AnswerLost() : toolFailure(wordOf(reason));
}

/** One tab of the desktop that shows a page of a check. */
type Tab = {
  /** Identify the tab. */
  readonly id: string;

  /** Supply the place of the page in the controlled browser. */
  readonly place: PageTarget;

  /** Identify the page that is shown in that place. A replacement gets another tab. */
  readonly shown: string;
};

/** Keep what the desktop knows beside the controlled browser. */
type Desktop = {
  /** Supply the browser that does the work. */
  readonly browser: ControlledBrowser;

  /** Supply the gate before the candidate. */
  readonly gate: Gate;

  /** Supply the directory in which pictures are left. */
  readonly captureRoot: string;

  /** Hold the tabs by their IDs. */
  readonly tabs: Map<string, Tab>;

  /** Map the printed handles to those of the controlled browser. */
  readonly handles: Map<string, string>;

  /** List the calls that reached a tab of somebody else. */
  readonly foreign: string[];
};

/** Name the tabs of somebody else. */
const decoyTab = "tab_decoy";

const unrelatedTab = "tab_unrelated";

/** Describe one row of the tab list. */
function tabRow(id: string, url: string, generation: number) {
  return {
    id,
    url,
    title: "Demo",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    generation,
  };
}

/** Give the tab of a page, and create it for a page that was not shown before. */
function tabOf({ tabs }: Desktop, place: PageTarget, shown: string) {
  /** The tab shows this page. */
  function isShown(tab: Tab) {
    return tab.shown === shown;
  }

  const known = [...tabs.values()].find(isShown);

  if (known !== undefined) {
    return known;
  }

  const tab: Tab = {
    id: `tab_${randomUUID()}`,
    place,
    shown,
  };

  tabs.set(tab.id, tab);

  return tab;
}

/** List the distinct places of the opened pages. */
function placesOf({ tabs }: Desktop) {
  const places = new Map<string, PageTarget>();

  for (const { place } of tabs.values()) {
    places.set(place.page, place);
  }

  return [...places.values()];
}

/** List the tabs: the decoy, the unrelated page and then the pages that are still there. */
async function listTabs(desktop: Desktop) {
  const rows = [
    tabRow(decoyTab, "about:blank#decoy", 1),
    tabRow(unrelatedTab, "about:blank#unrelated", 1),
  ];

  let focusedTabID = decoyTab;

  for (const place of placesOf(desktop)) {
    const state = await Effect.runPromise(Effect.result(desktop.browser.adapter.state(place)));

    // A closed page has no tab.
    if (Result.isFailure(state)) {
      continue;
    }

    const { target, generation, focused } = state.success;

    const tab = tabOf(desktop, place, target.page);

    rows.push(tabRow(tab.id, target.address, Number(generation.slice("generation-".length))));

    if (focused === true) {
      focusedTabID = tab.id;
    }
  }

  return {
    tabs: rows,
    focusedTabID,
  };
}

/** Find the tab of an ID that still shows its page, together with its row. */
async function reach(desktop: Desktop, tabID: string) {
  const listing = await listTabs(desktop);

  /** The row has this ID. */
  function hasId({ id }: ReturnType<typeof tabRow>) {
    return id === tabID;
  }

  const row = listing.tabs.find(hasId);

  const tab = desktop.tabs.get(tabID);

  const isMissing = row === undefined || tab === undefined;

  if (isMissing) {
    const isForeign = tabID === decoyTab || tabID === unrelatedTab;

    if (isForeign) {
      desktop.foreign.push(tabID);
    }

    throw toolFailure("tab_unavailable");
  }

  return {
    tab,
    row,
    listing,
  };
}

/** Open a page of the controlled browser in a new tab. */
async function openTab(desktop: Desktop, url: string) {
  const target = await controlled(desktop.browser.adapter.open(operationId, url));

  const tab = tabOf(desktop, target, target.page);

  return tabRow(tab.id, target.address, 1);
}

/** Name the shell and the candidate frame, or an error page when the tab left the site. */
function framesOf({ gate }: Desktop, row: ReturnType<typeof tabRow>) {
  const isInside = row.url.startsWith(`${gate.shell}/`);

  return {
    tab: row,
    frames: [
      {
        id: "frame-top",
        url: row.url,
        name: "",
      },
      {
        id: "frame-candidate",
        parentID: "frame-top",
        url: isInside ? `${gate.content}/` : "chrome-error://chromewebdata/",
        name: "candidate",
      },
    ],
  };
}

/** Print the lines of one element with a handle that the desktop keeps. */
function printedElement({ handles }: Desktop, { role, name, ref, text, value }: Element) {
  const handle = `@e${handles.size + 1}`;

  handles.set(handle, ref);

  const head = `  ${handle} [${role}] ${JSON.stringify(name)}`;

  if (value !== undefined) {
    return value === "" ? head : `${head} value=${JSON.stringify(value)}`;
  }

  const hasNoText = text === undefined || text === "";

  return hasNoText ? head : `${head}\n    [StaticText] ${JSON.stringify(text)}`;
}

/** Print the reading of the controlled browser as a snapshot. */
async function takeSnapshot(desktop: Desktop, tabID: string) {
  const { tab, row } = await reach(desktop, tabID);

  const elements = await controlled(desktop.browser.adapter.read(tab.place));

  /** Print one element. */
  function print(element: Element) {
    return printedElement(desktop, element);
  }

  const lines = ['[RootWebArea] "Demo" focused=true', ...elements.map(print)];

  return {
    tab: row,
    content: lines.join("\n"),
    truncated: false,
  };
}

/** Act on the element of a printed handle. */
async function actOnTab(
  desktop: Desktop,
  { tabID, ref }: typeof Pressed.Type,
  step: Parameters<BrowserAdapter["act"]>[2],
) {
  const { tab, row } = await reach(desktop, tabID);

  const handle = desktop.handles.get(ref) ?? "";

  await controlled(desktop.browser.adapter.act(tab.place, handle, step));

  return row;
}

/** Leave the picture of the controlled browser where the service leaves its pictures. */
async function takeScreenshot(desktop: Desktop, tabID: string) {
  const { tab, row } = await reach(desktop, tabID);

  const { place, claim } = await controlled(desktop.browser.adapter.capture(tab.place));

  const directory = join(desktop.captureRoot, sha256(Buffer.from(tabID)), randomUUID(), "0");

  const path = join(directory, "screenshot.png");

  await mkdir(directory, {
    recursive: true,
  });

  await copyFile(join(place.directory, claim.path), path);

  return {
    tab: row,
    files: [
      {
        id: "file-1",
        name: "screenshot.png",
        mime: "image/png",
        bytes: claim.size,
        path,
      },
    ],
  };
}

/** Close the page of a tab. */
async function closeTab(desktop: Desktop, tabID: string) {
  const { tab } = await reach(desktop, tabID);

  const closed = await controlled(desktop.browser.adapter.close(tab.place));

  if (closed === "gone") {
    throw toolFailure("tab_unavailable");
  }

  desktop.tabs.delete(tabID);

  return listTabs(desktop);
}

/** Read the input of `tabs.open`. */
const Opened = S.Struct({
  /** Supply the address. */
  url: S.String,
});

/** Read the input of a call about one tab. */
const OfTab = S.Struct({
  /** Identify the tab. */
  tabID: S.String,
});

/** Read the input of a click. */
const Pressed = S.Struct({
  /** Identify the tab. */
  tabID: S.String,

  /** Name the element. */
  ref: S.String,
});

/** Read the input of a filling. */
const Filled = S.Struct({
  /** Identify the tab. */
  tabID: S.String,

  /** Name the element. */
  ref: S.String,

  /** Supply the text. */
  text: S.String,
});

/** Answer one browser call of a program. It knows nothing of the client. */
async function handle(desktop: Desktop, call: string, input: unknown): Promise<unknown> {
  switch (call) {
    case "tabs.list":
      return listTabs(desktop);
    case "tabs.open":
      return openTab(desktop, S.decodeUnknownSync(Opened)(input).url);
    case "tabs.close":
      return closeTab(desktop, S.decodeUnknownSync(OfTab)(input).tabID);
    case "wait": {
      const { row } = await reach(desktop, S.decodeUnknownSync(OfTab)(input).tabID);

      return {
        ...row,
        met: true,
        waited: 1,
      };
    }
    case "evaluate": {
      const { tabID } = S.decodeUnknownSync(OfTab)(input);

      const { row, listing } = await reach(desktop, tabID);

      return {
        tab: row,
        value: listing.focusedTabID === tabID,
      };
    }
    case "frames": {
      const { row } = await reach(desktop, S.decodeUnknownSync(OfTab)(input).tabID);

      return framesOf(desktop, row);
    }
    case "snapshot":
      return takeSnapshot(desktop, S.decodeUnknownSync(OfTab)(input).tabID);
    case "click":
      return actOnTab(desktop, S.decodeUnknownSync(Pressed)(input), {
        action: "click",
      });
    case "fill": {
      const filled = S.decodeUnknownSync(Filled)(input);

      return actOnTab(desktop, filled, {
        action: "fill",
        value: filled.text,
      });
    }
    case "screenshot":
      return takeScreenshot(desktop, S.decodeUnknownSync(OfTab)(input).tabID);
    default:
      throw Error(`Unknown browser call: ${call}`);
  }
}

/** Give the programs the tools that the service gives them. */
function toolsOf(desktop: Desktop) {
  /** Build one tool. */
  function tool(call: string) {
    /** Hand the input to the desktop as the service sends it. */
    return function useTool(input: unknown) {
      return handle(desktop, call, wire(input));
    };
  }

  return {
    browser: {
      tabs: {
        list: tool("tabs.list"),
        open: tool("tabs.open"),
        close: tool("tabs.close"),
      },
      wait: tool("wait"),
      evaluate: tool("evaluate"),
      frames: tool("frames"),
      snapshot: tool("snapshot"),
      click: tool("click"),
      fill: tool("fill"),
      screenshot: tool("screenshot"),
    },
  };
}

/** Read what `create` is given. */
const Created = S.Struct({
  /** Name the session. */
  sessionID: S.String,

  /** Name the program. */
  name: S.String,

  /** Say when the service would run it by itself. */
  trigger: S.Struct({
    /** Mark one moment. */
    type: S.String,

    /** Supply the moment. */
    at: S.String,
  }),

  /** Supply the program. */
  action: S.Struct({
    /** Mark a program. */
    type: S.String,

    /** Supply its text. */
    code: S.String,

    /** Supply its data. */
    args: S.Unknown,
  }),
});

/** Read which row a request names. */
const Named = S.Struct({
  /** Identify the row. */
  automationID: S.String,
});

/** One saved program. */
type Saved = typeof Created.Type & {
  /** Identify the row. */
  readonly id: string;

  /** Count its runs. */
  runs: number;
};

/** Refuse as the service does while no desktop shows the session. */
function forbidden() {
  return Object.assign(new Error("Permission denied: browser"), {
    _tag: "ForbiddenError",
  });
}

/** Run the text of a program as the service does. */
async function execute(desktop: Desktop, { action }: Saved) {
  const program = `(async function program() {\n${action.code}\n})()`;

  const context = {
    tools: toolsOf(desktop),
    input: wire({
      args: action.args,
      now: 0,
      runs: 0,
    }),
  };

  const answer: unknown = await runInNewContext(program, context);

  return wire(answer);
}

/** Run a saved program and describe the row that the service answers. */
async function outcomeRow(desktop: Desktop, saved: Saved) {
  try {
    const { state } = await execute(desktop, saved);

    return {
      id: saved.id,
      status: "active",
      runCount: 1,
      lastOutcome: "fired",
      state,
    };
  } catch (cause) {
    if (cause instanceof AnswerLost) {
      throw cause;
    }

    const message = cause instanceof Error ? cause.message : String(cause);

    return {
      id: saved.id,
      status: "active",
      runCount: 0,
      lastOutcome: "failed",
      lastOutput: `Error: ${message}\n    at <program>:1:23`,
    };
  }
}

/** Name the programs of the closed list. */
const programs: ReadonlyMap<string, string> = new Map(Object.entries(browserCode));

/** Build the client over the desktop and record what it is asked. */
function desktopClient(desktop: Desktop) {
  const rows = new Map<string, Saved>();

  const requests: string[] = [];

  const created: Saved[] = [];

  /** Ask the controlled browser whether its host can still be reached. */
  async function isAttached() {
    const answer = await Effect.runPromise(Effect.result(desktop.browser.adapter.identify));

    return Result.isSuccess(answer);
  }

  /** Find a row. A request for another one is a defect. */
  function rowOf(input: unknown) {
    const { automationID } = S.decodeUnknownSync(Named)(input);

    const saved = rows.get(automationID);

    if (saved === undefined) {
      throw Error(`Unknown row: ${automationID}`);
    }

    return saved;
  }

  const client: BrowserClient = {
    experimental: {
      automation: {
        create:
          /** Keep a row without running it. */
          async function create(input: unknown) {
            const decoded = S.decodeUnknownSync(Created)(input);

            const program = decoded.name.replace("tessera-browser-", "");

            requests.push(`create ${program}`);

            if (programs.get(program) !== decoded.action.code) {
              throw Error(`The code of ${decoded.name} is not in the closed list`);
            }

            if (!(await isAttached())) {
              throw forbidden();
            }

            const saved: Saved = {
              ...decoded,
              id: `aut_${created.length + 1}`,
              runs: 0,
            };

            rows.set(saved.id, saved);

            created.push(saved);

            return wire({
              id: saved.id,
              name: saved.name,
              status: "active",
              runCount: 0,
            });
          },
        run:
          /** Run a row once. */
          async function run(input: unknown) {
            requests.push("run");

            const saved = rowOf(input);

            saved.runs += 1;

            if (saved.runs > 1) {
              throw Error(`${saved.name} was run twice`);
            }

            return wire(await outcomeRow(desktop, saved));
          },
        get:
          /** Answer a row whose outcome was never saved. */
          async function get(input: unknown) {
            requests.push("get");

            const { id, name } = rowOf(input);

            return wire({
              id,
              name,
              status: "active",
              runCount: 0,
            });
          },
        delete:
          /** Remove a row. */
          async function remove(input: unknown) {
            requests.push("delete");

            rows.delete(rowOf(input).id);
          },
      },
    },
    server: {
      info:
        /** Describe the service. */
        async function info() {
          requests.push("info");

          return wire(soundInfo);
        },
    },
  };

  /** Name the rows that are still saved. */
  function left() {
    /** Read the name of a row. */
    function nameOfRow({ name }: Saved) {
      return name;
    }

    return [...rows.values()].map(nameOfRow);
  }

  return {
    client,
    requests,
    created,
    left,
  };
}

/** Create an empty canonical directory. */
async function createDirectory() {
  return realpath(await mkdtemp(join(tmpdir(), "tessera-opencode-")));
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

/** Open the adapter over the desktop, a controlled browser and a gate. */
const openScene = Effect.fn(
  /** Everything closes with the scope of the test. */
  function* openDesktopScene(desktopHost: OpenCodeBrowserOptions["desktop"] = isolatedDesktop) {
    const site = yield* demoSite();

    const gate = yield* openGate(site.origin);

    const browser = yield* controlledBrowser();

    const captureRoot = yield* temporary;

    const desktop: Desktop = {
      browser,
      gate,
      captureRoot,
      tabs: new Map(),
      handles: new Map(),
      foreign: [],
    };

    const service = desktopClient(desktop);

    const adapter = openCodeBrowser({
      client: service.client,
      sessionID,
      workspace,
      captureRoot,
      desktop: desktopHost,
    });

    return {
      adapter,
      gate,
      browser,
      desktop,
      service,
    };
  },
);

/** Copy what happened to a page that the check did not open. */
function foreignEvents({ events }: ControlledBrowser) {
  /** Another page was reached. */
  function isForeign({ page }: PageEvent) {
    return page !== ownPage;
  }

  return events().filter(isForeign);
}

/** Answer one request of the fixed client. */
type Reply = (signal?: AbortSignal) => Promise<unknown>;

/** Answer with this value. */
function answers(value: unknown): Reply {
  /** Send the value as the service does. */
  return async function answer() {
    return wire(value);
  };
}

/** Reject with this error. */
function rejects(error: Error = new Error("No answer")): Reply {
  /** Fail the request. */
  return async function reject() {
    throw error;
  };
}

/** Keep what a test learns about a request that never answers. */
function hanging() {
  const signals: (AbortSignal | undefined)[] = [];

  let arrive = keepWaiting;

  const arrived = new Promise<void>(
    /** Keep the way to report the request. */
    function hold(resolve) {
      /** Say that the request is there. */
      arrive = function report() {
        resolve();
      };
    },
  );

  /** Never answer. */
  const reply: Reply = function neverAnswer(signal) {
    signals.push(signal);

    arrive();

    return new Promise(keepWaiting);
  };

  /** Wait until the request was made. */
  function untilArrived() {
    return arrived;
  }

  return {
    reply,
    signals,
    arrived: Effect.promise(untilArrived),
  };
}

/** Do nothing, so that a promise stays open. */
function keepWaiting() {}

/** Say what the requests of one program answer. An omitted key keeps the sound answer. */
type Behaviour = {
  /** Answer `create`. */
  readonly create?: Reply;

  /** Answer `run`. */
  readonly run?: Reply;

  /** Answer `get`. */
  readonly get?: Reply;

  /** Answer `delete`. */
  readonly delete?: Reply;
};

/** Describe a row whose program ended with this state. */
function fired(state: unknown) {
  return {
    id: "aut_1",
    status: "active",
    runCount: 1,
    lastOutcome: "fired",
    state,
  };
}

/** Describe a row whose program failed with this output. */
function failedRow(lastOutput: string) {
  return {
    id: "aut_1",
    status: "active",
    runCount: 0,
    lastOutcome: "failed",
    lastOutput,
  };
}

/** Describe a row without an outcome. */
const openRow = {
  id: "aut_1",
  status: "active",
  runCount: 0,
};

/** Answer a program with this state. */
function gives(state: unknown): Behaviour {
  return {
    run: answers(fired(state)),
  };
}

/** Fail a program with this output. */
function fails(lastOutput: string): Behaviour {
  return {
    run: answers(failedRow(lastOutput)),
  };
}

/** Change what the fixed client and its adapter are given. */
type FixedChanges = {
  /** Answer `server.info`. */
  readonly info?: Reply;

  /** Describe the desktop. */
  readonly desktop?: OpenCodeBrowserOptions["desktop"];

  /** Supply the capture root. */
  readonly captureRoot?: string;
};

/** Answer each program with fixed values. An unplanned program is a defect. */
function fixedClient(
  planned: Readonly<Record<string, Behaviour>>,
  {
    info = answers(soundInfo),
    desktop = isolatedDesktop,
    captureRoot = "/nowhere",
  }: FixedChanges = {},
) {
  const requests: string[] = [];

  const args: unknown[] = [];

  const rows = new Map<string, string>();

  const behaviours: Readonly<Record<string, Behaviour>> = {
    ready: gives({
      connected: true,
    }),
    ...planned,
  };

  /** Find the behaviour of the row that a request names. */
  function behaviourOf(input: unknown) {
    const { automationID } = S.decodeUnknownSync(Named)(input);

    return behaviours[rows.get(automationID) ?? ""] ?? {};
  }

  const client: BrowserClient = {
    experimental: {
      automation: {
        create:
          /** Keep the name of the program. */
          async function create(input: unknown, options) {
            const decoded = S.decodeUnknownSync(Created)(input);

            const program = decoded.name.replace("tessera-browser-", "");

            requests.push(`create ${program}`);

            args.push(decoded.action.args);

            const behaviour = behaviours[program];

            if (behaviour === undefined) {
              throw Error(`Unplanned program: ${program}`);
            }

            const id = `aut_${rows.size + 1}`;

            rows.set(id, program);

            const reply =
              behaviour.create ??
              answers({
                ...openRow,
                id,
              });

            const answer = await reply(options?.signal);

            return wire(answer);
          },
        run:
          /** Run as planned. */
          async function run(input: unknown, options) {
            requests.push("run");

            const reply = behaviourOf(input).run ?? rejects();

            return wire(await reply(options?.signal));
          },
        get:
          /** Read as planned. */
          async function get(input: unknown, options) {
            requests.push("get");

            const reply = behaviourOf(input).get ?? answers(openRow);

            return wire(await reply(options?.signal));
          },
        delete:
          /** Remove as planned. */
          async function remove(input: unknown, options) {
            requests.push("delete");

            await behaviourOf(input).delete?.(options?.signal);
          },
      },
    },
    server: {
      info:
        /** Describe the service as planned. */
        async function readInfo(options) {
          requests.push("info");

          return wire(await info(options?.signal));
        },
    },
  };

  const adapter = openCodeBrowser({
    client,
    sessionID,
    workspace,
    captureRoot,
    desktop,
  });

  return {
    adapter,
    requests,
    args,
  };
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

/** Expect a failure with this cause. */
function failure(reason: BrowserFailure["reason"]): Outcome {
  return {
    failed: reason,
  };
}

/** Name the page of the fixed cases. */
const fixedTarget: PageTarget = {
  identity: host,
  page: "tab_1",
  address: "http://t55.localhost:50265/",
};

/** Name the site of the fixed page. */
const fixedSite = "http://t55.localhost:50265/";

/** Click the element of the fixed cases. */
function clickFixed(adapter: BrowserAdapter) {
  return adapter.act(fixedTarget, "@e2", {
    action: "click",
  });
}

describe(
  "the identification of OpenCode Desktop",
  /** Check which answers name a usable host. */
  function describeIdentify() {
    it.effect(
      "gives the whole identity and runs only `ready`",
      /** The version and the process come from the service. */
      function identifiesHost() {
        return Effect.gen(
          /** Identify once. */
          function* identifyOnce() {
            const { adapter, requests } = fixedClient({});

            const outcome = yield* outcomeOf(adapter.identify);

            expect(outcome).toStrictEqual({
              answered: host,
            });
            expect(requests).toStrictEqual(["info", "create ready", "run", "delete"]);
            expect([...adapter.capabilities].sort()).toStrictEqual([
              "capture",
              "interact",
              "isolated-profile",
            ]);
            expect(adapter.captureNeeds).toBe("focus");
          },
        );
      },
    );

    it.live(
      "counts a desktop without a profile as shared and opens nothing",
      /** The runner refuses it before a tab exists. */
      function refusesShared() {
        return Effect.scoped(
          Effect.gen(
            /** Run the passing check. */
            function* runShared() {
              const { adapter, gate, desktop, service } = yield* openScene({
                build: "2.6.4",
              });

              const outcome = yield* runCheck(adapter, gate, passingCheck(), unsaved);

              expect(outcome).toStrictEqual({
                status: "inconclusive",
                reason: "isolation",
                assertions: [],
                gate: {
                  refused: 0,
                },
                capture: null,
                cleanup: "closed",
                host: {
                  ...host,
                  profile: "shared",
                },
              });
              expect([...adapter.capabilities].sort()).toStrictEqual(["capture", "interact"]);
              expect(desktop.tabs.size).toBe(0);
              expect(service.requests).toStrictEqual(["info", "create ready", "run", "delete"]);
            },
          ),
        );
      },
    );

    it.effect.each([
      {
        input: "no desktop",
        ready: {
          create: rejects(forbidden()),
        },
        info: answers(soundInfo),
      },
      {
        input: "a desktop that is not connected",
        ready: gives({
          connected: false,
        }),
        info: answers(soundInfo),
      },
      {
        input: "another version",
        ready: gives({
          connected: true,
        }),
        info: answers({
          ...soundInfo,
          version: "2.5.2",
        }),
      },
      {
        input: "no answer of `info`",
        ready: gives({
          connected: true,
        }),
        info: rejects(),
      },
      {
        input: "a rejected `create`",
        ready: {
          create: rejects(),
        },
        info: answers(soundInfo),
      },
      {
        input: "an answer of another form",
        ready: gives({
          connected: "yes",
        }),
        info: answers(soundInfo),
      },
    ])(
      "is unavailable with $input",
      /** No program but `ready` is created. */
      function refusesHost({ ready, info }) {
        return Effect.gen(
          /** Identify once. */
          function* identifyOnce() {
            const { adapter, requests } = fixedClient(
              {
                ready,
              },
              {
                info,
              },
            );

            const outcome = yield* outcomeOf(adapter.identify);

            /** The request created another program. */
            function isOtherProgram(request: string) {
              return request.startsWith("create ") && request !== "create ready";
            }

            expect(outcome).toStrictEqual(failure("unavailable"));
            expect(requests.filter(isOtherProgram)).toStrictEqual([]);
          },
        );
      },
    );
  },
);

/** Click once while `run` gives no answer and `get` answers this. */
function clickWithoutAnswer(get: Reply) {
  return Effect.gen(
    /** Note the outcome and the requests. */
    function* clickOnce() {
      const { adapter, requests } = fixedClient({
        click: {
          run: rejects(),
          get,
        },
      });

      const outcome = yield* outcomeOf(clickFixed(adapter));

      return {
        outcome,
        requests,
      };
    },
  );
}

/** Start a call in the background. */
function background(call: Effect.Effect<unknown, BrowserFailure>) {
  return Effect.forkChild(outcomeOf(call));
}

describe(
  "one call of a program",
  /** Check that a program runs once and that only a known outcome removes its row. */
  function describeCall() {
    it.effect.each([
      {
        input: "a saved success",
        get: answers(fired("sent")),
        outcome: {
          answered: undefined,
        },
        tail: ["delete"],
      },
      {
        input: "a saved failure",
        get: answers(failedRow("Error: [browser.stale_ref] Element ref @e2 is stale.")),
        outcome: failure("stale"),
        tail: ["delete"],
      },
      {
        input: "no outcome",
        get: answers(openRow),
        outcome: failure("uncertain"),
        tail: [],
      },
      {
        input: "a running program",
        get: answers({
          ...openRow,
          running: true,
        }),
        outcome: failure("uncertain"),
        tail: [],
      },
      {
        input: "a failed reading of the row",
        get: rejects(),
        outcome: failure("uncertain"),
        tail: [],
      },
    ])(
      "reads the row once after a lost answer with $input",
      /** `run` is sent once. */
      function readsRow({ get, outcome, tail }) {
        return Effect.gen(
          /** Click once. */
          function* clickOnce() {
            const result = yield* clickWithoutAnswer(get);

            expect(result).toStrictEqual({
              outcome,
              requests: ["create click", "run", "get", ...tail],
            });
          },
        );
      },
    );

    it.effect.each([
      {
        input: "an action",
        program: "click",
        reason: "lost",
        call: clickFixed,
        requests: ["create click"],
      },
      {
        input: "an identification",
        program: "ready",
        reason: "unavailable",
        call:
          /** Identify. */
          function identify(adapter: BrowserAdapter) {
            return adapter.identify;
          },
        requests: ["info", "create ready"],
      },
    ] as const)(
      "gives up `create` of $input after 10 seconds",
      /** Nothing was run. */
      function limitsCreate({ program, reason, call, requests: expected }) {
        return Effect.gen(
          /** Let the time pass. */
          function* waitForCreate() {
            const hang = hanging();

            const { adapter, requests } = fixedClient({
              [program]: {
                create: hang.reply,
              },
            });

            const fiber = yield* background(call(adapter));

            yield* hang.arrived;

            yield* TestClock.adjust("10 seconds");

            const outcome = yield* Fiber.join(fiber);

            expect(outcome).toStrictEqual(failure(reason));
            expect(requests).toStrictEqual(expected);
            expect(hang.signals.map(isAborted)).toStrictEqual([true]);
          },
        );
      },
    );

    it.effect(
      "asks for the row when `run` has not answered after 35 seconds",
      /** The request is aborted and the saved outcome counts. */
      function limitsRun() {
        return Effect.gen(
          /** Let the time pass in two parts. */
          function* waitForRun() {
            const hang = hanging();

            const { adapter, requests } = fixedClient({
              click: {
                run: hang.reply,
                get: answers(fired("sent")),
              },
            });

            const fiber = yield* background(clickFixed(adapter));

            yield* hang.arrived;

            yield* TestClock.adjust("34 seconds");

            const early = [...requests];

            yield* TestClock.adjust("1 second");

            const outcome = yield* Fiber.join(fiber);

            expect(early).toStrictEqual(["create click", "run"]);
            expect(outcome).toStrictEqual({
              answered: undefined,
            });
            expect(requests).toStrictEqual(["create click", "run", "get", "delete"]);
            expect(hang.signals.map(isAborted)).toStrictEqual([true]);
          },
        );
      },
    );

    it.effect.each([
      {
        input: "a success",
        behaviour: gives("sent"),
        outcome: {
          answered: undefined,
        },
      },
      {
        input: "a failure",
        behaviour: fails("Error: [browser.stale_ref] Element ref @e2 is stale."),
        outcome: failure("stale"),
      },
    ])(
      "keeps the result of $input when `delete` fails",
      /** The row is only housekeeping. */
      function ignoresDelete({ behaviour, outcome: expected }) {
        return Effect.gen(
          /** Click once. */
          function* clickOnce() {
            const { adapter } = fixedClient({
              click: {
                ...behaviour,
                delete: rejects(),
              },
            });

            const outcome = yield* outcomeOf(clickFixed(adapter));

            expect(outcome).toStrictEqual(expected);
          },
        );
      },
    );
  },
);

/** The signal was given and is aborted. */
function isAborted(signal: AbortSignal | undefined) {
  return signal?.aborted === true;
}

/** One call about a page, or about its search. */
type PageCall = {
  /** Name the call in the expectations. */
  readonly name: string;

  /** Name the program that the observation under test answers. */
  readonly program: string;

  /** Perform the call. */
  readonly run: (adapter: BrowserAdapter) => Effect.Effect<unknown, BrowserFailure>;
};

const pageCalls: readonly PageCall[] = [
  {
    name: "open",
    program: "open",
    run:
      /** Open a page. */
      function openPage(adapter) {
        return adapter.open(operationId, fixedTarget.address);
      },
  },
  {
    name: "state",
    program: "state",
    run:
      /** Read the state. */
      function readState(adapter) {
        return adapter.state(fixedTarget);
      },
  },
  {
    name: "read",
    program: "read",
    run:
      /** Read the page. */
      function readPage(adapter) {
        return adapter.read(fixedTarget);
      },
  },
  {
    name: "click",
    program: "click",
    run: clickFixed,
  },
  {
    name: "fill",
    program: "fill",
    run:
      /** Enter a text. */
      function fillElement(adapter) {
        return adapter.act(fixedTarget, "@e3", {
          action: "fill",
          value: "hello",
        });
      },
  },
  {
    name: "capture",
    program: "capture",
    run:
      /** Take a picture. */
      function takePagePicture(adapter) {
        return adapter.capture(fixedTarget);
      },
  },
  {
    name: "find",
    program: "find",
    run:
      /** Search the page. */
      function findPage(adapter) {
        return adapter.find({
          operationId,
          address: fixedTarget.address,
        });
      },
  },
  {
    name: "close",
    program: "close",
    run:
      /** Close the page. */
      function closePage(adapter) {
        return adapter.close(fixedTarget);
      },
  },
];

/** Name the causes of every call for one observation. */
type Causes = Readonly<Record<string, Outcome>>;

/** Expect the same cause from every call. */
function everywhere(reason: BrowserFailure["reason"]): Causes {
  /** Pair a call with the cause. */
  function entry({ name }: PageCall) {
    return [name, failure(reason)] as const;
  }

  return Object.fromEntries(pageCalls.map(entry));
}

/** Expect the causes of a missing desktop. */
const detached: Causes = {
  ...everywhere("lost"),
  open: failure("unavailable"),
};

/** Expect the causes of the empty word: a reading is lost, and an effect is uncertain. */
const unreadable: Causes = {
  ...everywhere("lost"),
  open: failure("uncertain"),
  click: failure("uncertain"),
  fill: failure("uncertain"),
  close: failure("uncertain"),
};

/** One observation and what each call makes of it. */
type WordRow = {
  /** Name the observation. */
  readonly input: string;

  /** Supply what the requests of the program answer. */
  readonly behaviour: Behaviour;

  /** Supply the outcome of each call. */
  readonly expected: Causes;

  /** List the requests from `create` of the program on, without its name. */
  readonly sent: readonly string[];
};

/** List the requests of a program with a known outcome. */
const known = ["run", "delete"];

/** List the requests of a program whose outcome stays unknown. */
const unsettled = ["run", "get"];

const words: readonly WordRow[] = [
  {
    input: "a forbidden `create`",
    behaviour: {
      create: rejects(forbidden()),
    },
    expected: detached,
    sent: [],
  },
  {
    input: "another failure of `create`",
    behaviour: {
      create: rejects(),
    },
    expected: detached,
    sent: [],
  },
  {
    input: "a denied permission",
    behaviour: fails("Permission denied: browser"),
    expected: detached,
    sent: known,
  },
  {
    input: "not_attached",
    behaviour: fails("Error: [browser.not_attached] No desktop.\n    at <program>:1:7"),
    expected: detached,
    sent: known,
  },
  {
    input: "tab_unavailable",
    behaviour: fails("Error: [browser.tab_unavailable] No open tab.\n    at <program>:1:7"),
    expected: {
      ...everywhere("lost"),
      close: {
        answered: "gone",
      },
    },
    sent: known,
  },
  {
    input: "stale_ref",
    behaviour: fails("Error: [browser.stale_ref] Element ref @e3 is stale.\n    at <program>:5:7"),
    expected: everywhere("stale"),
    sent: known,
  },
  {
    input: "a too large answer",
    behaviour: fails(
      "The automation's return value exceeded the 32768-byte output limit; return a smaller value",
    ),
    expected: everywhere("refused"),
    sent: known,
  },
  {
    input: "disconnected",
    behaviour: fails("Error: [browser.disconnected] The desktop app disconnected."),
    expected: unreadable,
    sent: known,
  },
  {
    input: "a word that is not at the beginning",
    behaviour: fails("Error: page said [browser.stale_ref]"),
    expected: unreadable,
    sent: known,
  },
  {
    input: "another failure",
    behaviour: fails("Execution timed out after 30000ms."),
    expected: unreadable,
    sent: known,
  },
  {
    input: "no answer and no outcome",
    behaviour: {
      run: rejects(),
    },
    expected: unreadable,
    sent: unsettled,
  },
  {
    input: "a state of another form",
    behaviour: gives({
      nonsense: true,
    }),
    expected: unreadable,
    sent: known,
  },
];

/** Perform one call against the observation and note what was sent for its program. */
function observe({ program, run }: PageCall, behaviour: Behaviour) {
  const { adapter, requests } = fixedClient({
    [program]: behaviour,
  });

  /** Read the requests after the call. */
  function note(outcome: Outcome) {
    const start = requests.lastIndexOf(`create ${program}`);

    return {
      outcome,
      sent: requests.slice(start),
    };
  }

  return outcomeOf(run(adapter)).pipe(Effect.map(note));
}

describe(
  "the error words of OpenCode Desktop",
  /** Check every observation against every call. */
  function describeWords() {
    it.effect.each(words)(
      "decides $input",
      /** Each call is compared with its requests, so nothing is repeated. */
      function decidesWord({ behaviour, expected, sent }: WordRow) {
        return Effect.gen(
          /** Run every call against the observation. */
          function* runCalls() {
            const results: Record<string, unknown> = {};

            const wanted: Record<string, unknown> = {};

            for (const call of pageCalls) {
              results[call.name] = yield* observe(call, behaviour);

              wanted[call.name] = {
                outcome: expected[call.name],
                sent: [`create ${call.program}`, ...sent],
              };
            }

            expect(results).toStrictEqual(wanted);
          },
        );
      },
    );
  },
);

/** Describe the tab of the fixed page as the program `state` answers it. */
function fixedTab(id: string) {
  return {
    tab: {
      id,
      url: fixedSite,
      generation: 6,
      focused: true,
    },
  };
}

/** Expect the state of the fixed site. */
function seenState(page: string, instance = "4711"): Outcome {
  return {
    answered: {
      target: {
        identity: {
          ...host,
          instance,
        },
        page,
        address: fixedSite,
      },
      generation: "6",
      focused: true,
    },
  };
}

describe(
  "the page on OpenCode Desktop",
  /** Check the opening, the state and the actions. */
  function describePage() {
    it.effect.each([true, false])(
      "gives the normalized target when the load is met: %s",
      /** The runner waits for the marker itself. */
      function normalizesAddress(met) {
        return Effect.gen(
          /** Open an address with a space and a letter outside of ASCII. */
          function* openOnce() {
            const { adapter, args } = fixedClient({
              open: gives({
                id: "tab_1",
              }),
              settle: gives({
                met,
              }),
            });

            const address = "http://t55.localhost:50265/a%20b?q=%C3%BC";

            const outcome = yield* outcomeOf(
              adapter.open(operationId, "http://t55.localhost:50265/a b?q=ü"),
            );

            expect(outcome).toStrictEqual({
              answered: {
                ...fixedTarget,
                address,
              },
            });
            expect(args).toStrictEqual([
              {},
              {
                address,
              },
              {
                tabID: "tab_1",
              },
            ]);
          },
        );
      },
    );

    it.effect.each([
      {
        input: "a forbidden `create`",
        settle: {
          create: rejects(forbidden()),
        },
      },
      {
        input: "tab_unavailable",
        settle: fails("Error: [browser.tab_unavailable] No open tab."),
      },
      {
        input: "stale_ref",
        settle: fails("Error: [browser.stale_ref] Stale."),
      },
      {
        input: "a too large answer",
        settle: fails("The return value exceeded the 32768-byte output limit"),
      },
      {
        input: "no answer",
        settle: {
          run: rejects(),
        },
      },
    ])(
      "is uncertain when `settle` ends with $input",
      /** The tab exists, and only `find` leads to it. */
      function keepsTab({ settle }) {
        return Effect.gen(
          /** Open once. */
          function* openOnce() {
            const { adapter } = fixedClient({
              open: gives({
                id: "tab_1",
              }),
              settle,
            });

            const outcome = yield* outcomeOf(adapter.open(operationId, fixedTarget.address));

            expect(outcome).toStrictEqual(failure("uncertain"));
          },
        );
      },
    );

    it.effect.each([
      {
        input: "its own tab",
        state: fixedTab("tab_1"),
        info: answers(soundInfo),
        expected: seenState("tab_1"),
      },
      {
        input: "another tab of the site",
        state: fixedTab("tab_2"),
        info: answers(soundInfo),
        expected: seenState("tab_2"),
      },
      {
        input: "a restarted service",
        state: fixedTab("tab_1"),
        info: answers({
          ...soundInfo,
          pid: 4712,
        }),
        expected: seenState("tab_1", "4712"),
      },
      {
        input: "no tab",
        state: {
          tab: null,
        },
        info: answers(soundInfo),
        expected: failure("lost"),
      },
      {
        input: "no answer of `info`",
        state: fixedTab("tab_1"),
        info: rejects(),
        expected: failure("lost"),
      },
    ])(
      "reads the state with $input",
      /** The identity is built anew. */
      function readsState({ state, info, expected }) {
        return Effect.gen(
          /** Read once. */
          function* readOnce() {
            const { adapter } = fixedClient(
              {
                state: gives(state),
              },
              {
                info,
              },
            );

            const outcome = yield* outcomeOf(adapter.state(fixedTarget));

            expect(outcome).toStrictEqual(expected);
          },
        );
      },
    );

    it.effect(
      "sends nothing for an empty handle",
      /** No element can be named. */
      function refusesEmptyHandle() {
        return Effect.gen(
          /** Click without a handle. */
          function* clickNothing() {
            const { adapter, requests } = fixedClient({});

            const outcome = yield* outcomeOf(
              adapter.act(fixedTarget, "", {
                action: "click",
              }),
            );

            expect(outcome).toStrictEqual(failure("refused"));
            expect(requests).toStrictEqual([]);
          },
        );
      },
    );

    it.effect.each(["moved", "lost"] as const)(
      "reports an action that answers %s",
      /** The program did not act, and it is sent once. */
      function reportsAction(state) {
        return Effect.gen(
          /** Click once. */
          function* clickOnce() {
            const { adapter, requests, args } = fixedClient({
              click: gives(state),
            });

            const outcome = yield* outcomeOf(clickFixed(adapter));

            expect(outcome).toStrictEqual(failure(state));
            expect(requests).toStrictEqual(["create click", "run", "delete"]);
            expect(args).toStrictEqual([
              {
                tabID: "tab_1",
                address: fixedTarget.address,
                ref: "@e2",
              },
            ]);
          },
        );
      },
    );

    it.effect.each([
      {
        input: "elements",
        state: {
          content: '[RootWebArea] "Demo"\n  @e2 [button] "Go"',
        },
        expected: {
          answered: [
            {
              role: "button",
              name: "Go",
              ref: "@e2",
              text: "Go",
            },
          ],
        },
      },
      {
        input: "no frame of the candidate",
        state: {
          content: null,
        },
        expected: {
          answered: [],
        },
      },
      {
        input: "a truncated snapshot",
        state: {
          truncated: true,
        },
        expected: failure("refused"),
      },
      {
        input: "a text that cannot be trusted",
        state: {
          content: "Go",
        },
        expected: failure("lost"),
      },
    ])(
      "reads $input",
      /** A part of a page never decides an assertion. */
      function readsPage({ state, expected }) {
        return Effect.gen(
          /** Read once. */
          function* readOnce() {
            const { adapter, args } = fixedClient({
              read: gives(state),
            });

            const outcome = yield* outcomeOf(adapter.read(fixedTarget));

            expect(outcome).toStrictEqual(expected);
            expect(args).toStrictEqual([
              {
                tabID: "tab_1",
                host: "http://t55.localhost:",
              },
            ]);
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

/** Name the directory of a picture as the service does. */
const pictureDirectory = `${"a".repeat(64)}/6f1c2b9e-0d4a-4c57-9a61-2f3b8e7d5c10/0`;

/** Lay out the files around a capture root. */
async function writePictures(base: string) {
  const root = join(base, "captures");

  const directory = join(root, pictureDirectory);

  await mkdir(directory, {
    recursive: true,
  });

  await writeFile(join(directory, "screenshot.png"), pictureOf(100));

  await writeFile(join(directory, "limit.png"), pictureOf(5_242_880));

  await writeFile(join(directory, "large.png"), pictureOf(5_242_881));

  await writeFile(join(base, "outside.png"), pictureOf(100));

  await symlink(join(base, "outside.png"), join(directory, "link.png"));

  return root;
}

/** Name one PNG file of an answer. */
function png(path: string) {
  return {
    mime: "image/png",
    path,
  };
}

/** Name a file of the picture directory. */
function inRoot(name: string) {
  return png(`ROOT/${pictureDirectory}/${name}`);
}

/** Take a picture while the service names these files. `ROOT` stands for the capture root. */
const captureNamed = Effect.fn(
  /** The root holds the prepared files. */
  function* captureFiles(files: readonly ReturnType<typeof png>[]) {
    const base = yield* temporary;

    /** Write the files. */
    function write() {
      return writePictures(base);
    }

    const root = yield* Effect.promise(write);

    /** Put the true root into a path. */
    function placed({ mime, path }: ReturnType<typeof png>) {
      return {
        mime,
        path: path.replace("ROOT", root),
      };
    }

    const { adapter, args } = fixedClient(
      {
        capture: gives(files.map(placed)),
      },
      {
        captureRoot: root,
      },
    );

    const outcome = yield* outcomeOf(adapter.capture(fixedTarget));

    return {
      root,
      args,
      outcome,
    };
  },
);

describe(
  "the picture of OpenCode Desktop",
  /** Check that only a sound file below the capture root is claimed. */
  function describeCapture() {
    it.live.each([
      {
        input: "a picture",
        name: "screenshot.png",
        size: 100,
      },
      {
        input: "a file of exactly 5 MiB",
        name: "limit.png",
        size: 5_242_880,
      },
    ])(
      "claims $input",
      /** The claim matches the file, and the output reader gives its bytes. */
      function claimsFile({ name, size }) {
        return Effect.scoped(
          Effect.gen(
            /** Take the picture and read it back. */
            function* takePicture() {
              const { root, args, outcome } = yield* captureNamed([inRoot(name)]);

              const place = {
                directory: root,
                workspace,
              };

              const claim = {
                path: `${pictureDirectory}/${name}`,
                size,
                digest: sha256(pictureOf(size)),
                type: "image/png",
              };

              const read = yield* openCodeOutputs.implementation.read(place, claim);

              expect(outcome).toStrictEqual({
                answered: {
                  place,
                  claim,
                },
              });
              expect(Buffer.from(read.bytes).equals(pictureOf(size))).toBe(true);
              expect(args).toStrictEqual([
                {
                  tabID: "tab_1",
                },
              ]);
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "a path outside of the root",
        files: [png("ROOT/../outside.png")],
      },
      {
        input: "the root itself",
        files: [png("ROOT")],
      },
      {
        input: "a relative path",
        files: [png(`${pictureDirectory}/screenshot.png`)],
      },
      {
        input: "another type",
        files: [
          {
            ...inRoot("screenshot.png"),
            mime: "image/jpeg",
          },
        ],
      },
      {
        input: "no file",
        files: [],
      },
      {
        input: "two files",
        files: [inRoot("screenshot.png"), inRoot("limit.png")],
      },
      {
        input: "a missing file",
        files: [inRoot("missing.png")],
      },
      {
        input: "a symbolic link",
        files: [inRoot("link.png")],
      },
      {
        input: "a file of 5 MiB and one byte",
        files: [inRoot("large.png")],
      },
    ])(
      "refuses $input",
      /** Nothing is claimed. */
      function refusesFile({ files }) {
        return Effect.scoped(
          Effect.gen(
            /** Take the picture. */
            function* takePicture() {
              const { outcome } = yield* captureNamed(files);

              expect(outcome).toStrictEqual(failure("refused"));
            },
          ),
        );
      },
    );
  },
);

describe(
  "the search and the close on OpenCode Desktop",
  /** Check what becomes of the page. */
  function describeCleanup() {
    it.effect.each([
      {
        input: "no tab",
        state: {
          connected: true,
          ids: [],
        },
        expected: {
          answered: null,
        },
      },
      {
        input: "one tab",
        state: {
          connected: true,
          ids: ["tab_1"],
        },
        expected: {
          answered: fixedTarget,
        },
      },
      {
        input: "two tabs",
        state: {
          connected: true,
          ids: ["tab_1", "tab_2"],
        },
        expected: failure("stale"),
      },
      {
        input: "no connected desktop",
        state: {
          connected: false,
          ids: [],
        },
        expected: failure("lost"),
      },
    ])(
      "finds $input",
      /** The program searches the site of the address. */
      function findsPage({ state, expected }) {
        return Effect.gen(
          /** Search once. */
          function* findOnce() {
            const { adapter, args } = fixedClient({
              find: gives(state),
            });

            const outcome = yield* outcomeOf(
              adapter.find({
                operationId,
                address: fixedTarget.address,
              }),
            );

            expect(outcome).toStrictEqual(expected);
            expect(args).toStrictEqual([
              {},
              {
                site: fixedSite,
              },
            ]);
          },
        );
      },
    );

    it.effect(
      "loses the page and searches nothing when the desktop is not identified",
      /** Without a desktop, a missing tab proves nothing. */
      function findsNothingWithoutHost() {
        return Effect.gen(
          /** Search once. */
          function* findOnce() {
            const { adapter, requests } = fixedClient({
              ready: gives({
                connected: false,
              }),
            });

            const outcome = yield* outcomeOf(
              adapter.find({
                operationId,
                address: fixedTarget.address,
              }),
            );

            expect(outcome).toStrictEqual(failure("lost"));
            expect(requests).toStrictEqual(["info", "create ready", "run", "delete"]);
          },
        );
      },
    );

    it.effect.each([
      {
        input: "an open tab",
        behaviour: gives("closed"),
        expected: "closed",
      },
      {
        input: "a missing tab",
        behaviour: fails("Error: [browser.tab_unavailable] No open tab."),
        expected: "gone",
      },
    ])(
      "closes $input",
      /** The tab is named by its ID only. */
      function closesPage({ behaviour, expected }) {
        return Effect.gen(
          /** Close once. */
          function* closeOnce() {
            const { adapter, args } = fixedClient({
              close: behaviour,
            });

            const outcome = yield* outcomeOf(adapter.close(fixedTarget));

            expect(outcome).toStrictEqual({
              answered: expected,
            });
            expect(args).toStrictEqual([
              {
                tabID: "tab_1",
              },
            ]);
          },
        );
      },
    );
  },
);

/** Take the passing case of the shared table. */
function passingCheck(): BrowserCheck {
  const [passing] = browserCases;

  if (passing === undefined) {
    throw Error("The shared table is empty");
  }

  return passing.check;
}

describe(
  "the shared cases on OpenCode Desktop",
  /** Check that the runner decides the common table with the adapter of OpenCode. */
  function describeCases() {
    it.live.each(browserCases)(
      "decides $name",
      /** The outcome matches, nothing foreign is reached and no row stays without cause. */
      function decidesCase(row: BrowserCase) {
        return Effect.scoped(
          Effect.gen(
            /** Switch the faults on, then run the check. */
            function* runCase() {
              const { adapter, gate, browser, desktop, service } = yield* openScene();

              row.prepare(browser.faults);

              const outcome = yield* runCheck(adapter, gate, row.check, unsaved);

              expect(outcome).toStrictEqual({
                ...row.expected,
                host,
              });
              expect(foreignEvents(browser)).toStrictEqual([]);
              expect(desktop.foreign).toStrictEqual([]);
              expect(browser.pages()).toContain(browser.unrelated);
              expect(browser.pages()).toContain(browser.decoy);
              expect(service.left()).toStrictEqual(
                row.name === "a lost answer" ? ["tessera-browser-fill"] : [],
              );
            },
          ),
        );
      },
      patient,
    );

    it.live(
      "sends the closed list of programs for a passing check with a picture",
      /** The whole list is compared in its order, and every row is inspected. */
      function sendsClosedList() {
        return Effect.scoped(
          Effect.gen(
            /** Run the passing case with a picture. */
            function* runPassing() {
              const { adapter, gate, service } = yield* openScene();

              const check: BrowserCheck = {
                ...passingCheck(),
                capture: true,
              };

              const outcome = yield* runCheck(adapter, gate, check, unsaved);

              /** Write the requests of one program. */
              function program(name: string) {
                return [`create ${name}`, "run", "delete"];
              }

              const identify = ["info", ...program("ready")];
              const state = ["info", ...program("state")];
              const read = program("read");
              const expected = [
                identify,
                identify,
                program("open"),
                program("settle"),
                state,
                read,
                state,
                read,
                program("click"),
                state,
                state,
                read,
                program("fill"),
                state,
                read,
                state,
                state,
                program("capture"),
                state,
                program("close"),
              ].flat();

              /** Keep what every row must have in common. */
              function commonOf({ sessionID: session, trigger, action, runs }: Saved) {
                const isListed = [...programs.values()].includes(action.code);

                return {
                  session,
                  trigger,
                  type: action.type,
                  isListed,
                  runs,
                };
              }

              const common = {
                session: sessionID,
                trigger: {
                  type: "at",
                  at: "2099-01-01T00:00:00Z",
                },
                type: "code",
                isListed: true,
                runs: 1,
              };

              /** Expect the common part of one row. */
              function expectedCommon() {
                return common;
              }

              expect(service.requests).toStrictEqual(expected);
              expect(service.created.map(commonOf)).toStrictEqual(
                service.created.map(expectedCommon),
              );
              expect(outcome.status).toBe("passed");
              expect(outcome.capture?.claim.path).toMatch(
                /^[a-f0-9]{64}\/[a-f0-9-]{36}\/0\/screenshot\.png$/u,
              );
            },
          ),
        );
      },
      patient,
    );

    it.live.each(["--flag", '$HOME `id` "q"', "${1}", ""])(
      "passes the text %j as data",
      /** The text arrives in the arguments and in the field, and the code stays constant. */
      function passesText(text) {
        return Effect.scoped(
          Effect.gen(
            /** Enter the text and expect its echo. */
            function* enterText() {
              const { adapter, gate, browser, service } = yield* openScene();

              const check: BrowserCheck = {
                ...passingCheck(),
                steps: [
                  {
                    action: "fill",
                    target: demo.field,
                    value: text,
                  },
                ],
                assertions: [
                  {
                    id: "note-repeated",
                    kind: "text",
                    target: demo.echo,
                    equals: text,
                  },
                ],
              };

              const outcome = yield* runCheck(adapter, gate, check, unsaved);

              /** The row enters a text. */
              function isFill({ name }: Saved) {
                return name === "tessera-browser-fill";
              }

              /** Keep the code and the text of a row. */
              function sentOf({ action }: Saved) {
                const { text: sent } = S.decodeUnknownSync(Filled)(action.args);

                return {
                  code: action.code,
                  text: sent,
                };
              }

              /** The event entered a text. */
              function isEntry({ action }: PageEvent) {
                return action === "fill";
              }

              expect(outcome.status).toBe("passed");
              expect(service.created.filter(isFill).map(sentOf)).toStrictEqual([
                {
                  code: browserCode.fill,
                  text,
                },
              ]);
              expect(browser.events().filter(isEntry)).toStrictEqual([
                {
                  page: ownPage,
                  action: "fill",
                  element: demo.field.name,
                  value: text,
                },
              ]);
            },
          ),
        );
      },
      patient,
    );
  },
);

/** Hold a real PNG picture of one transparent pixel, encoded as the desktop sends it. */
const onePixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Name the tabs that the stand-in reports. The two tabs that exist beside the client stay out. */
async function reportedState(desktop: Desktop) {
  const { tabs, focusedTabID } = await listTabs(desktop);

  /** The tab shows a page that a check opened. */
  function isOwn({ id }: ReturnType<typeof tabRow>) {
    return desktop.tabs.has(id);
  }

  return {
    tabs: tabs.filter(isOwn),
    focusedTabID: desktop.tabs.has(focusedTabID) ? focusedTabID : null,
  };
}

/** Do one command as the desktop does. A picture leaves as bytes, and no file is written here. */
async function resultOf(desktop: Desktop, call: string, input: unknown) {
  if (call === "screenshot") {
    const { row } = await reach(desktop, S.decodeUnknownSync(OfTab)(input).tabID);

    // The service adds the saved files to this value before it checks the whole answer.
    return {
      value: {
        tab: row,
      },
      files: [
        {
          id: `file_${randomUUID()}`,
          name: "screenshot.png",
          mime: "image/png",
          data: onePixel,
        },
      ],
    };
  }

  const answer = await handle(desktop, call, input);

  const isListing = call === "tabs.list" || call === "tabs.close";

  return {
    value: isListing ? await reportedState(desktop) : answer,
    files: [],
  };
}

/** The calls of the browser plugin 2.5.1 that a desktop uses. The service checks their content. */
const desktopCalls = {
  id: "experimental.browser",
  methods: {
    attach: {
      input: {},
      output: {},
    },
    state: {
      input: {},
      output: {},
    },
    command: {
      input: {},
      output: {},
    },
    result: {
      input: {},
      output: {},
    },
  },
  events: {
    control: {
      schema: {
        type: "object",
      },
    },
  },
} as const;

/** Read a command of the service. Its fields beside the name differ from call to call. */
const decodeCommand = S.decodeUnknownSync(
  S.Struct({
    action: S.StructWithRest(
      S.Struct({
        type: S.String,
      }),
      [S.Record(S.String, S.Unknown)],
    ),
  }),
);

/** Attach a stand-in desktop to a session of a real service and serve it for the scope. */
const standInDesktop = Effect.fn(
  /** Speak only the calls of the browser plugin, as the desktop does. */
  function* attachStandIn(
    service: Effect.Success<typeof heldService>,
    session: string,
    desktop: Desktop,
  ) {
    const rpc = OpenCode.make({
      baseUrl: service.baseUrl,
      headers: service.headers,
    }).rpc(desktopCalls);

    const location = {
      directory: service.directory,
    };

    const faults: unknown[] = [];

    const ending = new AbortController();

    let connectionID = "";

    let isAttached = false;

    /** Keep a failure that the end of the test does not explain. */
    function note(cause: unknown) {
      if (!ending.signal.aborted) {
        faults.push(cause);
      }
    }

    /** Send the open tabs of the current attachment. */
    async function report() {
      const state = await reportedState(desktop);

      await rpc.state(
        {
          sessionID: session,
          connectionID,
          state,
        },
        {
          location,
        },
      );
    }

    /** Take one command, do it and send what it gave. A changed tab list is sent first. */
    async function obey(requestID: unknown) {
      const ids = {
        sessionID: session,
        connectionID,
        requestID,
      };

      const command = await rpc.command(ids, {
        location,
      });

      const { action } = decodeCommand(command);

      const result = await resultOf(desktop, action.type, action);

      const changesTabs = action.type === "tabs.open" || action.type === "tabs.close";

      if (changesTabs) {
        await report();
      }

      await rpc.result(
        {
          ...ids,
          outcome: {
            type: "success",
            result,
          },
        },
        {
          location,
        },
      );
    }

    /** Answer every control event of the current attachment. */
    async function serve() {
      const events = rpc.events.subscribe("control", {
        signal: ending.signal,
      });

      for await (const { data } of events) {
        if (data.connectionID !== connectionID) {
          continue;
        }

        if (data.type === "attached") {
          await report();

          isAttached = true;
        }

        if (data.type === "command") {
          await obey(data.requestID).catch(note);
        }
      }
    }

    yield* Effect.acquireRelease(
      Effect.sync(
        /** Listen before the first attachment. */
        function startReading() {
          return serve().catch(note);
        },
      ),
      /** Detach and wait until nothing is read any more. */
      function stopReading(reading) {
        return Effect.promise(
          /** Abort every request of the stand-in. */
          function endReading() {
            ending.abort();

            return reading;
          },
        );
      },
    );

    /** Fail until the service has confirmed the current attachment. */
    const confirmed = Effect.suspend(
      /** Look at what the reader saw. */
      function lookForConfirmation() {
        return isAttached ? Effect.void : Effect.fail("unconfirmed");
      },
    );

    /** Attach once. An attachment without a confirmation is ended, so that the next one is alone. */
    const attachOnce = Effect.suspend(
      /** Send the attachment, which stays open while it lasts. */
      function attach() {
        const own = new AbortController();

        const signal = AbortSignal.any([ending.signal, own.signal]);

        connectionID = randomUUID();

        isAttached = false;

        /** Keep why the service ended an attachment that nobody aborted. */
        function noteEnd(cause: unknown) {
          if (!signal.aborted) {
            faults.push(cause);
          }
        }

        void rpc
          .attach(
            {
              sessionID: session,
              connectionID,
              version: 4,
            },
            {
              location,
              signal,
            },
          )
          .catch(noteEnd);

        /** End this attempt. */
        function withdraw() {
          return Effect.sync(
            /** Abort its request only. */
            function abortAttempt() {
              own.abort();
            },
          );
        }

        return confirmed.pipe(
          Effect.retry({
            schedule: Schedule.spaced(50),
            times: 40,
          }),
          Effect.onError(withdraw),
        );
      },
    );

    /** Say what the service refused. */
    function explainRefusal() {
      return new Error(`The service attached no desktop: ${faults.join(", ")}`);
    }

    yield* attachOnce.pipe(
      Effect.retry({
        times: 5,
      }),
      Effect.mapError(explainRefusal),
    );

    return {
      faults,
    };
  },
);

describe(
  "the programs over the wire of OpenCode 2.5.1",
  /** Check that a real service runs the constant programs and writes the picture. */
  function describeWire() {
    it.live(
      "passes a check with a picture through a real service",
      /** Only the desktop is a stand-in. No program stays and no model is asked. */
      function passesOverWire() {
        return Effect.scoped(
          Effect.gen(
            /** Identify without a desktop, attach one and run the passing check. */
            function* runOverWire() {
              const service = yield* heldService;

              const session = yield* createSession(service, "check");

              const client = OpenCode.make({
                baseUrl: service.baseUrl,
                headers: service.headers,
              });

              const site = yield* demoSite();

              const gate = yield* openGate(site.origin);

              const browser = yield* controlledBrowser();

              // The home of the service is canonical, so this path below it is too.
              const captureRoot = join(
                dirname(service.directory),
                "cache",
                "opencode",
                "browser-exports",
              );

              const desktop: Desktop = {
                browser,
                gate,
                captureRoot,
                tabs: new Map(),
                handles: new Map(),
                foreign: [],
              };

              const adapter = openCodeBrowser({
                client,
                sessionID: session,
                workspace,
                captureRoot,
                desktop: isolatedDesktop,
              });

              const before = yield* outcomeOf(adapter.identify);

              const standIn = yield* standInDesktop(service, session, desktop);

              yield* adapter.identify.pipe(
                Effect.retry({
                  schedule: Schedule.spaced(100),
                  times: 50,
                }),
              );

              const outcome = yield* runCheck(
                adapter,
                gate,
                {
                  ...passingCheck(),
                  capture: true,
                },
                unsaved,
              );

              /** Ask which process serves. */
              function readInfo() {
                return client.server.info();
              }

              /** Ask which programs are still saved. */
              function readRows() {
                return client.experimental.automation.list({
                  sessionID: session,
                });
              }

              const { pid } = yield* Effect.promise(readInfo);

              const rows = yield* Effect.promise(readRows);

              const picture = Buffer.from(onePixel, "base64");

              expect(before).toStrictEqual(failure("unavailable"));
              expect(outcome).toStrictEqual({
                ...browserCases[0]?.expected,
                host: {
                  ...host,
                  instance: String(pid),
                },
                capture: {
                  place: {
                    directory: captureRoot,
                    workspace,
                  },
                  claim: {
                    path: expect.stringMatching(/\.png$/u),
                    size: picture.length,
                    digest: sha256(picture),
                    type: "image/png",
                  },
                },
              });
              expect(standIn.faults).toStrictEqual([]);
              expect(rows).toStrictEqual([]);
              expect(service.calls()).toBe(0);
            },
          ),
        );
      },
      {
        timeout: 60_000,
      },
    );
  },
);

/** Turn a thrown value into an answer that compares as a whole. */
function nameDefect(defect: unknown) {
  return Effect.succeed({
    isTypeError: defect instanceof TypeError,
  });
}

/** Let 10 seconds pass on one request that never answers. */
function afterLimit(
  hang: ReturnType<typeof hanging>,
  { adapter, requests }: ReturnType<typeof fixedClient>,
  call: (adapter: BrowserAdapter) => Effect.Effect<unknown, BrowserFailure>,
) {
  return Effect.gen(
    /** Start the call, wait for the request and move the clock. */
    function* passLimit() {
      const fiber = yield* background(call(adapter));

      yield* hang.arrived;

      yield* TestClock.adjust("10 seconds");

      const outcome = yield* Fiber.join(fiber);

      return {
        outcome,
        requests,
        aborted: hang.signals.map(isAborted),
      };
    },
  );
}

describe(
  "the limits of one call",
  /** Check what is refused before a request and what ends a request. */
  function describeLimits() {
    it.effect(
      "is a defect to open an unusable address",
      /** The client receives nothing. */
      function refusesAddress() {
        return Effect.gen(
          /** Open once. */
          function* openOnce() {
            const { adapter, requests } = fixedClient({});

            const outcome = yield* outcomeOf(adapter.open(operationId, "not an address")).pipe(
              Effect.catchDefect(nameDefect),
            );

            expect(outcome).toStrictEqual({
              isTypeError: true,
            });
            expect(requests).toStrictEqual([]);
          },
        );
      },
    );

    it.effect(
      "gives up `get` after 10 seconds",
      /** The row stays, because nobody knows its outcome. */
      function limitsGet() {
        return Effect.gen(
          /** Lose the answer of `run` and hold `get`. */
          function* waitForGet() {
            const hang = hanging();

            const fixed = fixedClient({
              click: {
                run: rejects(),
                get: hang.reply,
              },
            });

            const result = yield* afterLimit(hang, fixed, clickFixed);

            expect(result).toStrictEqual({
              outcome: failure("uncertain"),
              requests: ["create click", "run", "get"],
              aborted: [true],
            });
          },
        );
      },
    );

    it.effect(
      "gives up `delete` after 10 seconds",
      /** The known outcome of the program still counts. */
      function limitsDelete() {
        return Effect.gen(
          /** Hold the removal of the row. */
          function* waitForDelete() {
            const hang = hanging();

            const fixed = fixedClient({
              click: {
                ...gives("sent"),
                delete: hang.reply,
              },
            });

            const result = yield* afterLimit(hang, fixed, clickFixed);

            expect(result).toStrictEqual({
              outcome: {
                answered: undefined,
              },
              requests: ["create click", "run", "delete"],
              aborted: [true],
            });
          },
        );
      },
    );

    it.effect(
      "gives up `server.info` after 10 seconds",
      /** No program is created for a service that says nothing. */
      function limitsInfo() {
        return Effect.gen(
          /** Hold the description of the service. */
          function* waitForInfo() {
            const hang = hanging();

            const fixed = fixedClient(
              {},
              {
                info: hang.reply,
              },
            );

            /** Identify. */
            function identify(adapter: BrowserAdapter) {
              return adapter.identify;
            }

            const result = yield* afterLimit(hang, fixed, identify);

            expect(result).toStrictEqual({
              outcome: failure("unavailable"),
              requests: ["info"],
              aborted: [true],
            });
          },
        );
      },
    );

    it.effect(
      "ends an uninterruptible close after 10 seconds",
      /** Nothing was sent, which is the same cause as for every other unsent call. */
      function limitsUninterruptible() {
        return Effect.gen(
          /** Close while `create` never answers. */
          function* closeOnce() {
            const hang = hanging();

            const fixed = fixedClient({
              close: {
                create: hang.reply,
              },
            });

            /** Close without a way to interrupt, as the runner does. */
            function close(adapter: BrowserAdapter) {
              return Effect.uninterruptible(adapter.close(fixedTarget));
            }

            const result = yield* afterLimit(hang, fixed, close);

            expect(result).toStrictEqual({
              outcome: failure("lost"),
              requests: ["create close"],
              aborted: [true],
            });
          },
        );
      },
    );
  },
);

/** Hold the first `create` of one program of a client until the test lets it go. */
function heldCreate(client: BrowserClient, program: string) {
  const arrived = Promise.withResolvers<void>();

  const released = Promise.withResolvers<void>();

  const { automation } = client.experimental;

  let isHeld = false;

  const held: BrowserClient = {
    experimental: {
      automation: {
        create:
          /** Keep back the first request of the program. */
          async function create(input, options) {
            const { name } = S.decodeUnknownSync(Created)(input);

            const isFirst = !isHeld && name === `tessera-browser-${program}`;

            if (isFirst) {
              isHeld = true;

              arrived.resolve();

              await released.promise;
            }

            return automation.create(input, options);
          },
        run: automation.run,
        get: automation.get,
        delete: automation.delete,
      },
    },
    server: client.server,
  };

  /** Wait until the request is held. */
  function untilArrived() {
    return arrived.promise;
  }

  return {
    client: held,
    arrived: Effect.promise(untilArrived),
    release: released.resolve,
  };
}

/** Interrupt a check while the first request of one program waits. */
function cancelWhileHeld(
  fiber: Fiber.Fiber<unknown, unknown>,
  held: ReturnType<typeof heldCreate>,
  program: string,
) {
  return Effect.gen(
    /** Send the interrupt, then answer the request that can't be interrupted. */
    function* cancel() {
      yield* held.arrived;

      const cancelling = yield* Effect.forkChild(Fiber.interrupt(fiber), {
        startImmediately: true,
      });

      // The opening can't be interrupted, so it ends only after its request is answered.
      if (program === "open") {
        held.release();
      }

      yield* Fiber.join(cancelling);
    },
  );
}

describe(
  "a cancelled check on OpenCode Desktop",
  /** Check that an interrupt leaves no page. The last row is the control. */
  function describeCancel() {
    it.live.each([
      {
        input: "`state` waits",
        program: "state",
      },
      {
        input: "`read` waits",
        program: "read",
      },
      {
        input: "`create` of `open` waits",
        program: "open",
      },
      {
        input: "nothing interrupts it",
        program: "none",
      },
    ])(
      "closes its page once when $input",
      /** Exactly one `close` names the tab that the check opened. */
      function closesAfterCancel({ program }) {
        return Effect.scoped(
          Effect.gen(
            /** Run the passing check and interrupt it. */
            function* runCancelled() {
              const { gate, browser, desktop, service } = yield* openScene();

              const held = heldCreate(service.client, program);

              const adapter = openCodeBrowser({
                client: held.client,
                sessionID,
                workspace,
                captureRoot: desktop.captureRoot,
                desktop: isolatedDesktop,
              });

              const fiber = yield* Effect.forkChild(
                runCheck(adapter, gate, passingCheck(), unsaved),
              );

              if (program !== "none") {
                yield* cancelWhileHeld(fiber, held, program);
              }

              const exit = yield* Fiber.await(fiber);

              /** Name the tabs and the runs of the rows of one program. */
              function tabsOf(wanted: string) {
                /** The row belongs to the program. */
                function isWanted({ name }: Saved) {
                  return name === `tessera-browser-${wanted}`;
                }

                /** Keep the tab and the count. */
                function tabAndRuns({ action, runs }: Saved) {
                  const { tabID } = S.decodeUnknownSync(OfTab)(action.args);

                  return {
                    tabID,
                    runs,
                  };
                }

                return service.created.filter(isWanted).map(tabAndRuns);
              }

              const settled = tabsOf("settle");

              expect({
                interrupted: Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause),
                opened: settled.length,
                closes: tabsOf("close"),
                isOpen: browser.pages().includes(ownPage),
                left: service.left(),
                foreign: foreignEvents(browser),
              }).toStrictEqual({
                interrupted: program !== "none",
                opened: 1,
                closes: settled,
                isOpen: false,
                left: [],
                foreign: [],
              });
            },
          ),
        );
      },
      patient,
    );
  },
);
