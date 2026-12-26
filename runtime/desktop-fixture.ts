import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { OpenCode } from "@opencode/client";
import { Effect, Schedule, Schema as S } from "effect";
import { stdioService } from "./service-fixture.ts";
import { configureModel, withLoopbackService } from "./loopback-fixture.ts";

const execute = promisify(execFile);

/** Name the driver of the interface. The desktop looks for a manifest with this name. */
const driveName = "tessera";

/** Find the engine of the browser below a home. The desktop would otherwise download it. */
const engineParts = ["Library", "Application Support", "co.anomaly.opencode", "browser-engine"];

/** Name the directories that the desktop may write to, each below its own home. */
const homeParts = ["config", "data", "cache", "state", "t", "drive"];

/** Refuse the check for updates at once. A test asks no host outside of this machine. */
const closedFeed = "http://127.0.0.1:9/";

/** Read the answer of the driver to one request. */
const driverAnswer = S.fromJsonString(
  S.Struct({
    /** Receive the number of the request. */
    id: S.Int,

    /** Receive the result, which a refused request lacks. */
    result: S.optionalKey(S.Unknown),
  }),
);

/** Read the nodes of the interface. */
const interfaceNodes = S.Struct({
  /** Receive every node that the window shows. */
  nodes: S.Array(
    S.Struct({
      /** Identify the node by its place. */
      id: S.String,

      /** Receive the number of its element, which a plain text lacks. */
      element: S.optionalKey(S.Int),
    }),
  ),
});

/** Read the size of the elements of the interface. */
const interfaceElements = S.Struct({
  /** Receive every element that can be used. */
  elements: S.Array(
    S.Struct({
      /** Receive the number of the element. */
      num: S.Int,

      /** Receive the width in points. */
      width: S.Finite,

      /** Receive the height in points. */
      height: S.Finite,
    }),
  ),
});

/** A real service that a test holds for a scope. */
type HeldService = Parameters<Parameters<typeof withLoopbackService>[1]>[0];

/** A service of the test that a desktop can show. */
export type ShownService = {
  /** Supply the loopback address. */
  readonly baseUrl: string;

  /** Supply the credentials of a client. */
  readonly headers: Record<string, string>;
};

/** Return the installed application that the variable names. */
function installedApplication() {
  const application = process.env.TESSERA_TEST_DESKTOP ?? "";

  if (!isAbsolute(application)) {
    throw Error("Set TESSERA_TEST_DESKTOP to the installed OpenCode.app");
  }

  return application;
}

/** Copy a directory. On APFS the copy shares its blocks with the original. */
function copyDirectory(source: string, target: string) {
  return execute("/bin/cp", ["-c", "-R", source, target]);
}

/** Find a loopback port that is free now. */
async function freePort() {
  const server = createServer();

  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  server.close();

  await once(server, "close");

  const hasPort = typeof address === "object" && address !== null;

  if (!hasPort) {
    throw Error("The probe for a port has no TCP address");
  }

  return address.port;
}

/** A copy of the application and of its browser engine, which every desktop of one test file shares. */
export type DesktopCopy = {
  /** Locate everything that belongs to the copy. */
  readonly base: string;

  /** Locate the copied application. */
  readonly application: string;

  /** Locate the copied engine. The first desktop adds the part that its version lacks. */
  readonly engine: string;
};

/** One start of the copy with a home and a browser profile of its own. */
type Installation = {
  /** Supply the shared copy. */
  readonly copy: DesktopCopy;

  /** Locate the home of this start only. */
  readonly home: string;

  /** Supply the port of the interface driver. */
  readonly port: number;
};

/**
 * Copy the installed application and its browser engine. Nothing of the profile of the person is
 * read or copied.
 * @returns The copy. `removeDesktop` has to remove it.
 */
export async function copyDesktop(): Promise<DesktopCopy> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tc-")));

  const application = join(base, "OpenCode.app");

  const engine = join(base, "engine");

  await copyDirectory(installedApplication(), application);

  await copyDirectory(join(homedir(), ...engineParts), engine);

  return {
    base,
    application,
    engine,
  };
}

/** Create an empty home that uses the shared engine. */
async function install(copy: DesktopCopy): Promise<Installation> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "td-")));

  const engine = join(home, ...engineParts);

  for (const part of homeParts) {
    mkdirSync(join(home, part));
  }

  mkdirSync(join(engine, ".."), {
    recursive: true,
  });

  symlinkSync(copy.engine, engine);

  const port = await freePort();

  const backend = await freePort();

  const manifest = {
    endpoints: {
      ui: `ws://127.0.0.1:${port}`,
      backend: `ws://127.0.0.1:${backend}`,
    },
  };

  writeFileSync(join(home, "drive", `${driveName}.json`), JSON.stringify(manifest));

  return {
    copy,
    home,
    port,
  };
}

/** Read the version of the copied application. */
async function applicationVersion({ application }: DesktopCopy) {
  const { stdout } = await execute("/usr/bin/plutil", [
    "-extract",
    "CFBundleShortVersionString",
    "raw",
    join(application, "Contents", "Info.plist"),
  ]);

  return stdout.trim();
}

/** List the processes that run a file below one of these directories. */
async function processesBelow(directories: readonly string[]) {
  const { stdout } = await execute("/bin/ps", ["-Axo", "pid=,command="], {
    maxBuffer: 64 * 1024 * 1024,
  });

  return stdout
    .split("\n")
    .filter(
      /** The process belongs to the test only, because the directories have random names. */
      function isOwn(line) {
        return directories.some(
          /** The command names a file below this directory. */
          function isBelow(directory) {
            return line.includes(directory);
          },
        );
      },
    )
    .map(
      /** Read its number. */
      function processOf(line) {
        return Number.parseInt(line, 10);
      },
    );
}

/** End one process, which may be gone already. */
function endProcess(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process ended by itself since it was listed.
  }
}

/**
 * End whatever still runs from these directories, and wait up to five seconds until it is gone.
 * A process that ends later would write its files again after their removal.
 */
async function endRemaining(directories: readonly string[]) {
  for (let look = 0; look < 50; look += 1) {
    const left = await processesBelow(directories);

    if (left.length === 0) {
      return;
    }

    left.forEach(endProcess);

    await delay(100);
  }

  throw Error("A process of the desktop did not end");
}

/** Name every place of one start. The engine runs through the link in the home, its helpers do not. */
function placesOf({ copy, home }: Installation) {
  return [copy.base, home];
}

/** Remove a directory whose last files can still be written for a moment. */
function removeDirectory(path: string) {
  rmSync(path, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}

/** Make the system forget the copy, then remove it. */
export async function removeDesktop(copy: DesktopCopy) {
  const register =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

  await endRemaining([copy.base]);

  await execute(register, ["-u", copy.application]);

  removeDirectory(copy.base);
}

/** End whatever still runs from this start, then remove its home. */
async function uninstall(installation: Installation) {
  await endRemaining(placesOf(installation));

  removeDirectory(installation.home);
}

/** Read the password that a client of the service sends. */
function passwordOf({ headers }: ShownService) {
  const credentials = headers.authorization?.replace("Basic ", "") ?? "";

  return Buffer.from(credentials, "base64").toString("utf8").replace("opencode:", "");
}

/** Keep the desktop inside of its home and connect it to the service of the test only. */
function desktopEnvironment({ home }: Installation, service: ShownService) {
  return {
    HOME: home,
    CFFIXED_USER_HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    // The short name keeps the sockets of the engine below the limit of their path.
    TMPDIR: `${join(home, "t")}/`,
    LANG: "en_US.UTF-8",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    OPENCODE_SERVER_URL: service.baseUrl,
    OPENCODE_SERVER_PASSWORD: passwordOf(service),
    OPENCODE_NO_LOCAL_SERVER: "1",
    OPENCODE_RUNE_UPDATE_FEED: closedFeed,
    OPENCODE_DRIVE: driveName,
    DRIVE_REGISTRY_DIR: join(home, "drive"),
  };
}

/** Start the copy. The system keychain of the person is never asked. */
function launch(installation: Installation, service: ShownService) {
  const program = join(installation.copy.application, "Contents", "MacOS", "OpenCode");

  return spawn(program, ["--use-mock-keychain"], {
    cwd: installation.home,
    env: desktopEnvironment(installation, service),
    stdio: "ignore",
  });
}

/** End the desktop, and force it if it does not follow within five seconds. */
async function endDesktop(child: ChildProcess) {
  const hasEnded = child.exitCode !== null || child.signalCode !== null;

  if (hasEnded) {
    return;
  }

  const closed = once(child, "close");

  /** End a desktop that did not follow. */
  function force() {
    child.kill("SIGKILL");
  }

  const timer = setTimeout(force, 5000);

  child.kill("SIGTERM");

  await closed;

  clearTimeout(timer);
}

/** Open the connection to the interface driver of a desktop. */
function connectDriver({ port }: Installation) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);

  const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();

  socket.addEventListener(
    "open",
    /** Hand the open connection over. */
    function opened() {
      resolve(socket);
    },
  );

  socket.addEventListener(
    "error",
    /** Tell that the desktop does not listen yet. */
    function refused() {
      reject(Error("The desktop does not listen"));
    },
  );

  return promise;
}

/** Send one request to the driver and wait for the answer with its number. */
function askDriver(socket: WebSocket, id: number, method: string, params: object) {
  const { promise, resolve } = Promise.withResolvers<unknown>();

  /** Take the answer to this request and ignore every other message. */
  function receive({ data }: MessageEvent) {
    const answer = S.decodeUnknownSync(driverAnswer)(data);

    if (answer.id === id) {
      socket.removeEventListener("message", receive);

      resolve(answer.result);
    }
  }

  socket.addEventListener("message", receive);

  socket.send(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  );

  return promise;
}

/** Use the window of one desktop as a person would. */
function interfaceDriver(socket: WebSocket) {
  let sent = 0;

  /** Send one request within ten seconds. */
  function ask(method: string, params: object = {}) {
    return Effect.tryPromise({
      /** Number the request. */
      try: function send() {
        sent += 1;

        return askDriver(socket, sent, method, params);
      },

      /** Name the request without the content of the window. */
      catch: function lostRequest() {
        return Error(`The desktop refused ${method}`);
      },
    }).pipe(Effect.timeout("10 seconds"));
  }

  /** Introduce the test to the desktop. */
  const greet = ask("simulation.handshake", {
    client: {
      name: driveName,
      version: "1",
    },
    expectedRole: "ui",
    offeredVersions: [1],
    requiredCapabilities: [],
    optionalCapabilities: ["ui.snapshot", "ui.click.semantic", "ui.state"],
  });

  /** Find the number of the first element at a place. */
  const locate = Effect.fn(function* findElement(place: string) {
    const { nodes } = S.decodeUnknownSync(interfaceNodes)(yield* ask("ui.snapshot"));

    const node = nodes.find(
      /** The place is the end of the ID, which the desktop shortens to its last part if it is unique. */
      function isWanted({ id, element }) {
        const isPlace = `/${id}`.endsWith(`/${place}`);

        return isPlace && element !== undefined;
      },
    );

    if (node?.element === undefined) {
      return yield* Effect.fail(Error(`The window does not show ${place}`));
    }

    return node.element;
  });

  /** Click the element at a place once the window shows it. */
  const press = Effect.fn(function* pressElement(place: string) {
    const target = yield* locate(place).pipe(
      Effect.retry({
        schedule: Schedule.spaced(200),
        times: 100,
      }),
    );

    const { elements } = S.decodeUnknownSync(interfaceElements)(yield* ask("ui.state"));

    const element = elements.find(
      /** The element has the number of the node. */
      function isTarget({ num }) {
        return num === target;
      },
    );

    yield* ask("ui.click", {
      target,
      x: Math.floor(Math.min((element?.width ?? 2) / 2, 60)),
      y: Math.floor((element?.height ?? 2) / 2),
    });
  });

  return {
    greet,
    press,
  };
}

/** The tabs that a desktop shows for one session. */
const shownTabs = S.Struct({
  /** Receive every open tab. */
  tabs: S.Array(
    S.Struct({
      /** Identify the tab. */
      id: S.String,

      /** Receive the address of its top document. */
      url: S.String,
    }),
  ),

  /** Identify the tab in front. */
  focusedTabID: S.NullOr(S.String),
});

/** Name a new tab. */
const openedTab = S.Struct({
  /** Identify the tab. */
  id: S.String,
});

/** What a person does in the browser of a session, each as one constant program. */
const personCode = {
  /** Look at the tabs. */
  look: `const { tabs, focusedTabID } = await tools.browser.tabs.list({});
return { state: { tabs: tabs.map(({ id, url }) => ({ id, url })), focusedTabID } };`,

  /** Open an address and wait for its page. */
  open: `const { id } = await tools.browser.tabs.open({ url: input.args.address });
await tools.browser.wait({ tabID: id, condition: "load" });
return { state: { id } };`,

  /** Bring a tab to the front. */
  focus: `await tools.browser.tabs.focus({ tabID: input.args.tabID });
return { state: "done" };`,

  /** Close a tab. */
  close: `await tools.browser.tabs.close({ tabID: input.args.tabID });
return { state: "done" };`,

  /** Load the page of a tab again. */
  reload: `await tools.browser.reload({ tabID: input.args.tabID });
return { state: "done" };`,

  /** Send a tab to another address. */
  send: `await tools.browser.navigate({ tabID: input.args.tabID, url: input.args.address });
return { state: "done" };`,

  /** Read the elements of a tab as text. */
  read: `const { content } = await tools.browser.snapshot({ tabID: input.args.tabID, maxChars: 30000 });
return { state: content };`,
} as const;

/**
 * Use the browser of one session as its person would, past the adapter under test.
 * @param service The service that a desktop shows.
 * @param sessionID The session whose tabs are used.
 * @returns One action for each thing that a person does. A refused action fails the test.
 */
export function sessionBrowser(service: ShownService, sessionID: string) {
  const { automation } = OpenCode.make({
    baseUrl: service.baseUrl,
    headers: service.headers,
  }).experimental;

  /** Prepare a program without running it. The service refuses this while no desktop shows the session. */
  function prepare(code: string, args: Record<string, string>) {
    return automation.create({
      sessionID,
      name: "person",
      trigger: {
        type: "at",
        at: "2099-01-01T00:00:00Z",
      },
      action: {
        type: "code",
        code,
        args,
      },
    });
  }

  /** Run one program and leave no automation behind. */
  async function perform(name: keyof typeof personCode, args: Record<string, string>) {
    const { id } = await prepare(personCode[name], args);

    const { lastOutcome, state } = await automation.run({
      automationID: id,
    });

    await automation.delete({
      automationID: id,
    });

    if (lastOutcome !== "fired") {
      throw Error(`The person could not ${name}`);
    }

    return state;
  }

  /** Describe one action, which starts when its Effect runs. */
  function act(name: keyof typeof personCode, args: Record<string, string>) {
    return Effect.promise(
      /** Do it once. */
      function doOnce() {
        return perform(name, args);
      },
    );
  }

  /** Fail until a desktop shows the session. The question runs nothing. */
  const attached = Effect.tryPromise({
    /** Prepare a program and remove it again. */
    try: async function askService() {
      const { id } = await prepare(personCode.look, {});

      await automation.delete({
        automationID: id,
      });
    },

    /** Name the session that no desktop shows. */
    catch: function notAttached() {
      return Error(`No desktop shows the session ${sessionID}`);
    },
  });

  return {
    attached,

    /** Read the open tabs and the one in front. */
    look: Effect.map(act("look", {}), S.decodeUnknownSync(shownTabs)),

    /** Open an address in front and return the ID of its tab. */
    open: function openAddress(address: string) {
      return Effect.map(
        act("open", {
          address,
        }),
        /** Read the ID. */
        function idOf(state) {
          return S.decodeUnknownSync(openedTab)(state).id;
        },
      );
    },

    /** Bring a tab to the front. */
    focus: function focusTab(tabID: string) {
      return Effect.asVoid(
        act("focus", {
          tabID,
        }),
      );
    },

    /** Close a tab. */
    close: function closeTab(tabID: string) {
      return Effect.asVoid(
        act("close", {
          tabID,
        }),
      );
    },

    /** Load the page of a tab again. */
    reload: function reloadTab(tabID: string) {
      return Effect.asVoid(
        act("reload", {
          tabID,
        }),
      );
    },

    /** Send a tab to another address. */
    send: function sendTab(tabID: string, address: string) {
      return Effect.asVoid(
        act("send", {
          tabID,
          address,
        }),
      );
    },

    /** Read the elements of a tab as the snapshot text of the desktop. */
    read: function readTab(tabID: string) {
      return Effect.map(
        act("read", {
          tabID,
        }),
        S.decodeUnknownSync(S.String),
      );
    },
  };
}

/**
 * Hold one real service without any model answer for the scope.
 * @returns Its address, credentials, workspace and the count of its model calls.
 */
export const heldService = Effect.acquireRelease(
  Effect.promise(
    /** Start the service and keep it until it is released. */
    async function startService() {
      const ended = Promise.withResolvers<void>();

      const started = Promise.withResolvers<HeldService>();

      const driver = {
        homePath: realpathSync,
        setup: configureModel,

        /** Refuse a model call, because no browser check needs one. */
        respond: function refuseModel() {
          throw Error("A browser check asked the model");
        },
        ...stdioService,
      };

      const finished = withLoopbackService(
        driver,
        /** Hand the service over and wait for the end of the scope. */
        async function hold(service) {
          started.resolve(service);

          await ended.promise;
        },
      );

      finished.catch(started.reject);

      return {
        service: await started.promise,

        /** End the service and report a failure of its run. */
        release: function release() {
          ended.resolve();

          return finished;
        },
      };
    },
  ),
  /** End the service with the scope. */
  function endService({ release }) {
    return Effect.promise(release);
  },
).pipe(
  Effect.map(
    /** Hide the release from the test. */
    function onlyService({ service }) {
      return service;
    },
  ),
);

/** Create an empty session of a service. A desktop shows it in its list. */
export function createSession(service: HeldService, title: string) {
  return Effect.promise(
    /** Ask the service once. */
    async function askForSession() {
      const { session } = OpenCode.make({
        baseUrl: service.baseUrl,
        headers: service.headers,
      });

      const { id } = await session.create({
        title,
        location: {
          directory: service.directory,
        },
        model: {
          id: "fixture",
          providerID: "probe",
        },
      });

      return id;
    },
  );
}

/**
 * Start OpenCode Desktop with a home and a browser profile of its own.
 *
 * Desktops that share a copy run one after another, because the end of one ends every process of
 * the copy.
 * @param copy The application and the engine to run.
 * @param service The service of the test, the only one that the desktop knows.
 * @returns The build, its home and the actions of the person in front of it. All ends with the scope.
 */
export const desktop = Effect.fn(function* openDesktop(copy: DesktopCopy, service: ShownService) {
  const installation = yield* Effect.acquireRelease(
    Effect.promise(
      /** Create the home. */
      function createHome() {
        return install(copy);
      },
    ),

    /** Remove the home and end everything that still uses it. */
    function remove(own) {
      return Effect.promise(
        /** End and delete. */
        function removeHome() {
          return uninstall(own);
        },
      );
    },
  );

  const build = yield* Effect.promise(
    /** Read the version once. */
    function readVersion() {
      return applicationVersion(copy);
    },
  );

  const child = yield* Effect.acquireRelease(
    Effect.sync(
      /** Start the copy. */
      function start() {
        return launch(installation, service);
      },
    ),

    /** End the desktop before its files. */
    function end(started) {
      return Effect.promise(
        /** Wait for its end. */
        function endStarted() {
          return endDesktop(started);
        },
      );
    },
  );

  const connection = Effect.tryPromise({
    /** Connect once. */
    try: function connect() {
      return connectDriver(installation);
    },

    /** Tell that the window is not ready yet. */
    catch: function notReady() {
      return Error("The desktop shows no window");
    },
  });

  const socket = yield* Effect.acquireRelease(
    Effect.retry(connection, {
      schedule: Schedule.spaced(200),
      times: 100,
    }),

    /** Close the connection before the desktop ends. */
    function disconnect(open) {
      return Effect.sync(
        /** Close it. */
        function closeSocket() {
          open.close();
        },
      );
    },
  );

  const { greet, press } = interfaceDriver(socket);

  yield* greet;

  /** Click the session in the list and give the desktop three seconds to attach it. */
  const choose = Effect.fn(function* chooseSession(sessionID: string) {
    yield* press("home");

    yield* press(`r-${sessionID}`);

    yield* sessionBrowser(service, sessionID).attached.pipe(
      Effect.retry({
        schedule: Schedule.spaced(100),
        times: 30,
      }),
    );
  });

  /** Open the tab of a session until the service may use the browser for it. A click can get lost. */
  function show(sessionID: string) {
    return Effect.retry(choose(sessionID), {
      times: 4,
    });
  }

  const shutdown = Effect.promise(
    /** End the desktop and the engine that would outlive it. */
    async function endAll() {
      await endDesktop(child);

      await endRemaining(placesOf(installation));
    },
  );

  return {
    build,
    home: installation.home,
    show,
    shutdown,
  };
});
