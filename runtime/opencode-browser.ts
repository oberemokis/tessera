import { isAbsolute, relative } from "node:path";
import type { OpenCodeClient } from "@opencode/client";
import { Effect, Result, Schema as S } from "effect";
import type { Element } from "../core/browser.ts";
import { claimPicture } from "./browser-picture.ts";
import {
  BrowserFailure,
  type BrowserAdapter,
  type BrowserCapability,
  type HostIdentity,
  type PageAction,
  type PageCapture,
  type PageIntent,
  type PageState,
  type PageTarget,
} from "./browser.ts";
import {
  askService,
  runProgram,
  type AutomationCalls,
  type CallFailed,
  type Program,
  type ProgramSession,
} from "./opencode-program.ts";
import { readSnapshot } from "./opencode-snapshot.ts";

/** The only calls of the OpenCode service that the browser needs. */
export type BrowserClient = {
  /** Reach the automations of the service. */
  readonly experimental: {
    /** Supply the four calls. */
    readonly automation: AutomationCalls;
  };

  /** Describe the service. */
  readonly server: Pick<
    OpenCodeClient["server"],
    /** Read the version and the process. */
    "info"
  >;
};

/** Describe the desktop that shows the pages. OpenCode itself tells neither of the two. */
type DesktopHost = {
  /** Name the exact build of the desktop. */
  readonly build: string;

  /**
   * Name the profile of the desktop. The trusted host may set this only for a desktop that it
   * started with a home directory of its own. `OPENCODE_BROWSER_PROFILE` does not isolate: a second
   * start with it attached to the running engine and received its cookies. Without this key the
   * desktop counts as shared, and no check runs in it.
   */
  readonly profile?: string;
};

/** Say which session shows the page of a check, and where the service leaves its pictures. */
export type OpenCodeBrowserOptions = {
  /** Reach the service that the desktop is attached to. */
  readonly client: BrowserClient;

  /** Identify the session that the desktop shows. It is never the session of an agent stage. */
  readonly sessionID: string;

  /** Supply the workspace lease of the check. */
  readonly workspace: string;

  /** Supply the canonical directory in which this service leaves its pictures. */
  readonly captureRoot: string;

  /** Describe the desktop. */
  readonly desktop: DesktopHost;
};

/** Name the cause of a failure as every adapter does. */
type Reason = BrowserFailure["reason"];

/** List the words after which no desktop shows the session or nothing was run. */
const detachedWords: ReadonlySet<string> = new Set(["denied", "not_attached", "unsent"]);

/** Translate the words that mean the same for every call. */
const reasons: ReadonlyMap<string, Reason> = new Map<string, Reason>([
  ["tab_unavailable", "lost"],
  ["stale_ref", "stale"],
  ["too_large", "refused"],
]);

/** Report a cause without a text of the page or the service. */
function failure(reason: Reason) {
  return new BrowserFailure({
    reason,
  });
}

/** Translate a word by the tables, and every unknown one by the reason of the call. */
function translate({ word }: CallFailed, detached: Reason, fallback: Reason) {
  if (detachedWords.has(word)) {
    return failure(detached);
  }

  return failure(reasons.get(word) ?? fallback);
}

/** A host that does not answer as expected offers no browser. */
function failedIdentification(cause: CallFailed) {
  return translate(cause, "unavailable", "unavailable");
}

/** Explain a failed opening. Before a page exists, an absent desktop has lost nothing. */
function failedOpening(cause: CallFailed) {
  return translate(cause, "unavailable", "uncertain");
}

/** Without a usable answer to a change, nobody knows whether it took effect. */
function uncertainEffect(cause: CallFailed) {
  return translate(cause, "lost", "uncertain");
}

/** Without a usable answer to a reading, the page counts as gone. */
function lostReading(cause: CallFailed) {
  return translate(cause, "lost", "lost");
}

/** The tab exists already, so whatever failed after its opening, only `find` leads to it. */
function unsettledPage() {
  return failure("uncertain");
}

/** A search needs the host that may still show the page, so without it the page counts as gone. */
function lostHost() {
  return failure("lost");
}

/** Read who answers. */
const readService = S.decodeUnknownEffect(
  S.Struct({
    /** Accept only the version whose programs and answers were verified. */
    version: S.Literal("2.5.1"),

    /** Identify the process. */
    pid: S.Int,
  }),
);

/** Read whether a desktop shows the session. */
const readConnection = S.decodeUnknownEffect(
  S.Struct({
    /** Receive whether a desktop is attached. */
    connected: S.Boolean,
  }),
);

/** Read the tab that was opened. */
const readNewTab = S.decodeUnknownEffect(
  S.Struct({
    /** Identify the tab. */
    id: S.String,
  }),
);

/** Read whether a tab has loaded its page. */
const readLoad = S.decodeUnknownEffect(
  S.Struct({
    /** Receive whether the load ended in time. */
    met: S.Boolean,
  }),
);

/** Read the tab that shows the site now. */
const readCurrentTab = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the tab, or null if no tab shows the site. */
    tab: S.NullOr(
      S.Struct({
        /** Identify the tab. */
        id: S.String,

        /** Receive the address of the top document. */
        url: S.String,

        /** Receive the count of the navigations of the top document. */
        generation: S.Int,

        /** Receive whether the tab is visible and has the focus. */
        focused: S.Boolean,
      }),
    ),
  }),
);

/** Read the snapshot of the candidate frame. */
const readContent = S.decodeUnknownEffect(
  S.Union([
    /** The snapshot was too long, so a part of it is missing. */
    S.Struct({
      /** Mark an incomplete snapshot. */
      truncated: S.Literal(true),
    }),

    /** The snapshot is complete. */
    S.Struct({
      /** Receive the text, or null if the page shows no frame of the candidate. */
      content: S.NullOr(S.String),
    }),
  ]),
);

/** Read what became of an action. */
const readReceipt = S.decodeUnknownEffect(
  S.Literals([
    /** The action was sent to the element. */
    "sent",
    /** The tab had left its address, so nothing was sent. */
    "moved",
    /** There was no such tab, so nothing was sent. */
    "lost",
  ]),
);

/** One file of a picture on the host of the service. */
const PictureFile = S.Struct({
  /** Receive the media type. */
  mime: S.String,

  /** Receive the path of the file. It is not trusted. */
  path: S.String,
});

/** Receive one file of a picture on the host of the service. */
type PictureFile = typeof PictureFile.Type;

/** Read the files of a picture. */
const readPictures = S.decodeUnknownEffect(S.Array(PictureFile));

/** Read the tabs of a site. */
const readFoundTabs = S.decodeUnknownEffect(
  S.Struct({
    /** Receive whether a desktop is attached. Without one, a missing tab proves nothing. */
    connected: S.Boolean,

    /** Identify the tabs. */
    ids: S.Array(S.String),
  }),
);

/** Read the end of a tab. */
const readClosedTab = S.decodeUnknownEffect(S.Literal("closed"));

/** Identify the desktop together with the service that it is attached to. */
function identityOf(
  { build, profile = "shared" }: DesktopHost,
  { version, pid }: Effect.Success<ReturnType<typeof readService>>,
): HostIdentity {
  return {
    adapter: "opencode",
    build: `desktop ${build}, service ${version}`,
    instance: String(pid),
    profile,
  };
}

/** Bind the closed list of calls to one session and its desktop. There is no other call. */
function createCalls({ client, sessionID, desktop }: OpenCodeBrowserOptions) {
  const session: ProgramSession = {
    automation: client.experimental.automation,
    sessionID,
  };

  /** Run one program of the closed list. */
  function run<A>(program: Program<A>) {
    return runProgram(session, program);
  }

  /** Ask the service who runs. */
  function readIdentity() {
    /** Request the version and the process. */
    function requestInfo(signal: AbortSignal) {
      return client.server.info({
        signal,
      });
    }

    /** Add what only the options know. */
    function describeHost(service: Effect.Success<ReturnType<typeof readService>>) {
      return identityOf(desktop, service);
    }

    return askService({
      request: requestInfo,
      readAnswer: readService,
    }).pipe(Effect.map(describeHost));
  }

  /** Ask whether a desktop shows the session. */
  function checkConnection() {
    return run({
      name: "ready",
      args: {},
      readState: readConnection,
    });
  }

  /** Open a tab. */
  function openTab(address: string) {
    return run({
      name: "open",
      args: {
        address,
      },
      readState: readNewTab,
    });
  }

  /** Wait until a tab has loaded its page. */
  function awaitLoad(tabID: string) {
    return run({
      name: "settle",
      args: {
        tabID,
      },
      readState: readLoad,
    });
  }

  /** Read the tab of a page, or another one of its site if it is gone. */
  function readTab({ page, address }: PageTarget) {
    return run({
      name: "state",
      args: {
        tabID: page,
        site: siteOf(address),
      },
      readState: readCurrentTab,
    });
  }

  /** Take a snapshot of the candidate frame. */
  function takeSnapshot({ page, address }: PageTarget) {
    return run({
      name: "read",
      args: {
        tabID: page,
        host: candidateHostOf(address),
      },
      readState: readContent,
    });
  }

  /** Act on an element while the page is still at its address. */
  function performAction({ page, address }: PageTarget, ref: string, step: PageAction) {
    const element = {
      tabID: page,
      address,
      ref,
    };

    if (step.action === "click") {
      return run({
        name: "click",
        args: element,
        readState: readReceipt,
      });
    }

    return run({
      name: "fill",
      args: {
        ...element,
        text: step.value,
      },
      readState: readReceipt,
    });
  }

  /** Take a picture of a tab. */
  function takeScreenshot(tabID: string) {
    return run({
      name: "capture",
      args: {
        tabID,
      },
      readState: readPictures,
    });
  }

  /** Look for the tabs of a site. */
  function findTabs(site: string) {
    return run({
      name: "find",
      args: {
        site,
      },
      readState: readFoundTabs,
    });
  }

  /** Close a tab. */
  function closeTab(tabID: string) {
    return run({
      name: "close",
      args: {
        tabID,
      },
      readState: readClosedTab,
    });
  }

  return {
    readIdentity,
    checkConnection,
    openTab,
    awaitLoad,
    readTab,
    takeSnapshot,
    performAction,
    takeScreenshot,
    findTabs,
    closeTab,
  };
}

/** The closed list of calls of one session. */
type Calls = ReturnType<typeof createCalls>;

/** Write an address as a browser reports it. An unusable address is a defect of the caller. */
function normalizeAddress(address: string) {
  return new URL(address).href;
}

/** Name the site of a page. The slash keeps out a longer port that begins with the same digits. */
function siteOf(address: string) {
  return `${new URL(address).origin}/`;
}

/** Name the host of the candidate frame, which differs from the page only by its port. */
function candidateHostOf(address: string) {
  return `http://${new URL(address).hostname}:`;
}

/** Describe a page by the ID of its tab. */
function targetOf(identity: HostIdentity, page: string, address: string): PageTarget {
  return {
    identity,
    page,
    address,
  };
}

/** Identify the service and the desktop that is attached to it. */
function identifyHost(calls: Calls): Effect.Effect<HostIdentity, BrowserFailure> {
  return Effect.gen(
    /** Run no program on a service of another version. */
    function* identifyConnected() {
      const identity = yield* calls.readIdentity().pipe(Effect.mapError(failedIdentification));

      const { connected } = yield* calls
        .checkConnection()
        .pipe(Effect.mapError(failedIdentification));

      if (!connected) {
        return yield* failure("unavailable");
      }

      return identity;
    },
  );
}

/** Open one page in a new tab. */
function openPage(calls: Calls, address: string): Effect.Effect<PageTarget, BrowserFailure> {
  return Effect.gen(
    /** Wait for the load, because the generation of the tab grows until then. */
    function* openAndSettle() {
      // An unusable address has to show before anything is sent.
      const normalized = normalizeAddress(address);

      const identity = yield* identifyHost(calls);

      const { id } = yield* calls.openTab(normalized).pipe(Effect.mapError(failedOpening));

      // An unfinished load is no failure, because the runner waits for the marker itself.
      yield* calls.awaitLoad(id).pipe(Effect.mapError(unsettledPage));

      return targetOf(identity, id, normalized);
    },
  );
}

/** Read which tab shows the site now. The caller compares it with the saved one. */
function readState(calls: Calls, target: PageTarget): Effect.Effect<PageState, BrowserFailure> {
  return Effect.gen(
    /** Identify the service anew, so that a restart shows. */
    function* identifyAndRead() {
      const identity = yield* calls.readIdentity().pipe(Effect.mapError(lostReading));

      const { tab } = yield* calls.readTab(target).pipe(Effect.mapError(lostReading));

      if (tab === null) {
        return yield* failure("lost");
      }

      const state: PageState = {
        target: targetOf(identity, tab.id, tab.url),
        generation: String(tab.generation),
        focused: tab.focused,
      };

      return state;
    },
  );
}

/** Read the elements of the candidate frame. */
function readFrame(
  calls: Calls,
  target: PageTarget,
): Effect.Effect<readonly Element[], BrowserFailure> {
  return Effect.gen(
    /** Refuse a part of a page, because it must not decide an assertion. */
    function* readWhole() {
      const answer = yield* calls.takeSnapshot(target).pipe(Effect.mapError(lostReading));

      if ("truncated" in answer) {
        return yield* failure("refused");
      }

      // Without its frame, the page shows no element of the candidate.
      if (answer.content === null) {
        return [];
      }

      const elements = readSnapshot(answer.content);

      if (elements === null) {
        return yield* failure("lost");
      }

      return elements;
    },
  );
}

/** Send one action once. The receipt says nothing about its effect. */
function actOnPage(
  calls: Calls,
  target: PageTarget,
  ref: string,
  step: PageAction,
): Effect.Effect<void, BrowserFailure> {
  return Effect.gen(
    /** Send nothing for an element without a handle, because no argument could name it. */
    function* sendAction() {
      if (ref === "") {
        return yield* failure("refused");
      }

      const receipt = yield* calls
        .performAction(target, ref, step)
        .pipe(Effect.mapError(uncertainEffect));

      if (receipt !== "sent") {
        return yield* failure(receipt);
      }
    },
  );
}

/** Give the absolute path of the only file if it is a PNG picture, and null otherwise. */
function picturePathOf(files: readonly PictureFile[]) {
  const [file, ...others] = files;

  const isOnlyPicture = file !== undefined && others.length === 0 && file.mime === "image/png";

  if (!isOnlyPicture) {
    return null;
  }

  return isAbsolute(file.path) ? file.path : null;
}

/** Take a picture and claim its file. */
function capturePage(
  calls: Calls,
  { captureRoot, workspace }: OpenCodeBrowserOptions,
  target: PageTarget,
): Effect.Effect<PageCapture, BrowserFailure> {
  return Effect.gen(
    /** Name the file relative to the root that the trusted host chose. */
    function* photographAndClaim() {
      const files = yield* calls.takeScreenshot(target.page).pipe(Effect.mapError(lostReading));

      const path = picturePathOf(files);

      if (path === null) {
        return yield* failure("refused");
      }

      // A path outside of the root begins with `..` here, which the claim refuses.
      const claim = yield* claimPicture(captureRoot, relative(captureRoot, path));

      const picture: PageCapture = {
        place: {
          directory: captureRoot,
          workspace,
        },
        claim,
      };

      return picture;
    },
  );
}

/** Find the page of an operation by its site, whose random host name belongs to one operation. */
function findPage(
  calls: Calls,
  { address }: PageIntent,
): Effect.Effect<PageTarget | null, BrowserFailure> {
  return Effect.gen(
    /** Refuse to choose between two tabs. */
    function* searchSite() {
      const normalized = normalizeAddress(address);

      const identity = yield* identifyHost(calls).pipe(Effect.mapError(lostHost));

      const { connected, ids } = yield* calls
        .findTabs(siteOf(normalized))
        .pipe(Effect.mapError(lostReading));

      if (!connected) {
        return yield* failure("lost");
      }

      const [page, ...others] = ids;

      if (others.length > 0) {
        return yield* failure("stale");
      }

      return page === undefined ? null : targetOf(identity, page, normalized);
    },
  );
}

/** Say whether a page was closed now or was already gone. */
type PageEnding = Effect.Success<ReturnType<BrowserAdapter["close"]>>;

/** Close the tab of a page by its ID. A tab that the desktop does not find is gone. */
function closePage(calls: Calls, { page }: PageTarget): Effect.Effect<PageEnding, BrowserFailure> {
  return Effect.gen(
    /** Send the close once. */
    function* closeOnce() {
      const closing = yield* Effect.result(calls.closeTab(page));

      if (Result.isSuccess(closing)) {
        return closing.success;
      }

      if (closing.failure.word === "tab_unavailable") {
        return "gone";
      }

      return yield* uncertainEffect(closing.failure);
    },
  );
}

/** List what the desktop supports. Only a profile of its own counts as isolated. */
function capabilitiesOf({ profile }: DesktopHost): BrowserAdapter["capabilities"] {
  const capabilities = new Set<BrowserCapability>(["capture", "interact"]);

  if (profile !== undefined) {
    capabilities.add("isolated-profile");
  }

  return capabilities;
}

/**
 * Run checks in the browser of OpenCode Desktop. Every call is a constant program that names its
 * tab by ID, and nothing is repeated here.
 * @param options The service, the session, the directory of the pictures and the desktop.
 * @returns The adapter. Nothing is started or opened before a check asks for it.
 */
export function openCodeBrowser(options: OpenCodeBrowserOptions): BrowserAdapter {
  const calls = createCalls(options);

  /** Open the page of an operation. Its address alone is enough to find it again. */
  function openOwn(_operationId: string, address: string) {
    return openPage(calls, address);
  }

  /** Read the state of a page. */
  function readCurrent(target: PageTarget) {
    return readState(calls, target);
  }

  /** Read the elements of a page. */
  function readElements(target: PageTarget) {
    return readFrame(calls, target);
  }

  /** Act on an element of a page. */
  function act(target: PageTarget, ref: string, step: PageAction) {
    return actOnPage(calls, target, ref, step);
  }

  /** Take a picture of a page. */
  function capture(target: PageTarget) {
    return capturePage(calls, options, target);
  }

  /** Find the page of an operation. */
  function find(intent: PageIntent) {
    return findPage(calls, intent);
  }

  /** Close a page. */
  function close(target: PageTarget) {
    return closePage(calls, target);
  }

  return {
    capabilities: capabilitiesOf(options.desktop),
    captureNeeds: "focus",
    // Every request is built when it runs, so this value sends nothing yet.
    identify: identifyHost(calls),
    open: openOwn,
    state: readCurrent,
    read: readElements,
    act,
    capture,
    find,
    close,
  };
}
