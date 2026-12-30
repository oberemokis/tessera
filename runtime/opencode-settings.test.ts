import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { jsonDigest, sha256 } from "../digest.ts";
import {
  activationEvidence,
  approvedDocument,
  documentEvidence,
  restrictedEnvironment,
  routeDigest,
  startRecord,
  startRecordName,
  systemSettings,
  type RestrictedRoute,
} from "./opencode-settings.ts";
import {
  decideRestriction,
  restrictionDigest,
  type Control,
  type ControlEvidence,
} from "./restrictions.ts";
import {
  compiledFileDigest,
  compiledPath,
  excusing,
  mandatory,
  recordPath,
  startupControls,
} from "./route-fixture.ts";

/** Name a place that a shared service would read besides the compiled settings. */
type Place =
  /** A settings directory in the home directory. */
  | "personal"
  /** A directory above the checkout. */
  | "ancestor"
  /** The checkout itself. */
  | "worktree";

/** Hold the directories of one disposable set of settings. */
type Layout = {
  /** The temporary root of everything below. */
  readonly base: string;

  /** The compiled settings directory. */
  readonly settings: string;

  /** The home directory of the service. */
  readonly home: string;

  /** The data directory of the dedicated service. */
  readonly data: string;

  /** The parent of both checkouts. */
  readonly parent: string;

  /** The first checkout. */
  readonly first: string;

  /** The second checkout beside the first one. */
  readonly second: string;
};

/** The process ID of the service that the route names. */
const pid = 4242;

/** A private value that no result may repeat. */
const privateText = "https://user:synthetic-token-7f3a@example.invalid/mcp";

/** The server entry that the route approves. */
const approvedServer = {
  type: "remote",
  url: "https://docs.example.invalid/mcp",
};

/** A compiled document without any problem. */
const cleanDocument = {
  automations: false,
  lsp: false,
  formatter: false,
  update: "disable",
};

/** The tables and columns of the OpenCode database that hold settings of an account. */
const accountTables = `
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT);
  CREATE TABLE account (id TEXT PRIMARY KEY);
  CREATE TABLE account_state (id INTEGER PRIMARY KEY, active_account_id TEXT);
  CREATE TABLE control_account (email TEXT);
`;

/** The temporary directories that the current test created. */
const temporaryDirectories: string[] = [];

/** Remove every temporary directory of the finished test. */
function removeTemporaryDirectories() {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

afterEach(removeTemporaryDirectories);

/** Write one file and create its parent directories. */
function writeText(path: string, text: string) {
  mkdirSync(dirname(path), {
    recursive: true,
  });

  writeFileSync(path, text);
}

/** Locate the database of OpenCode below a data directory. */
function databasePath(data: string) {
  return join(data, "opencode", "opencode.db");
}

/** Run statements on the database below a data directory, creating it first, and close it. */
function writeDatabase(data: string, statements: string) {
  const path = databasePath(data);

  mkdirSync(dirname(path), {
    recursive: true,
  });

  const database = new DatabaseSync(path);

  try {
    database.exec(statements);
  } finally {
    database.close();
  }
}

/** Describe the start that the service records in its data directory. */
type StartRecord = Parameters<typeof startRecord>[0];

/**
 * The record that matches a dedicated route with the compiled bytes that exist now, of a service
 * that was started for the first checkout.
 */
function exactRecord({ settings, data, home, first }: Layout): StartRecord {
  return {
    pid,
    settings,
    data,
    home,
    checkout: first,
    settingsDigest: compiledFileDigest({
      settings,
    }),
    variables: [],
  };
}

/** Record one start in a data directory with the fields that the service writes. */
function writeRecord(data: string, record: StartRecord) {
  const path = recordPath({
    data,
  });

  writeText(path, JSON.stringify(startRecord(record)));
}

/** Create the compiled settings, recorded clean data, a home and two checkouts with one parent. */
function createLayout(compiled: string = JSON.stringify(cleanDocument)): Layout {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tessera-settings-")));

  temporaryDirectories.push(base);

  const layout = {
    base,
    settings: join(base, "settings"),
    home: join(base, "home"),
    data: join(base, "data"),
    parent: join(base, "checkouts"),
    first: join(base, "checkouts", "first"),
    second: join(base, "checkouts", "second"),
  };

  for (const directory of [layout.settings, layout.home, layout.first, layout.second]) {
    mkdirSync(directory, {
      recursive: true,
    });
  }

  writeText(compiledPath(layout), compiled);

  writeDatabase(layout.data, accountTables);

  writeRecord(layout.data, exactRecord(layout));

  for (const checkout of [layout.first, layout.second]) {
    createRepository(join(checkout, ".git"));
  }

  return layout;
}

/** A `HEAD` text that names a branch, as Git writes it. */
const branchHead = "ref: refs/heads/main\n";

/** Create a Git directory with the entries that make it a repository. */
function createRepository(path: string, head: string = branchHead) {
  for (const name of ["objects", "refs"]) {
    mkdirSync(join(path, name), {
      recursive: true,
    });
  }

  writeText(join(path, "HEAD"), head);
}

/** Approve one restricted review without a service. */
function approvedRoute(): RestrictedRoute {
  return {
    restriction: {
      stage: "STAGE-review",
      optional: ["compaction", "skills"],
    },
    agent: "reviewer",
    tools: ["read", "skill"],
    skills: [
      {
        id: "review",
        digest: sha256("Review the change."),
      },
      {
        id: "testing",
        digest: sha256("Check the tests."),
      },
    ],
    servers: [
      {
        name: "docs",
        digest: jsonDigest(approvedServer),
      },
      {
        name: "search",
        digest: jsonDigest({
          type: "local",
        }),
      },
    ],
    instructions: [
      {
        path: "AGENTS.md",
        digest: sha256("Read first."),
      },
      {
        path: "docs/AGENTS.md",
        digest: sha256("Write plainly."),
      },
    ],
    warming: false,
    settingsDigest: sha256(JSON.stringify(cleanDocument)),
  };
}

/** Approve the same review on the service of a layout, with the compiled bytes that exist now. */
function dedicatedRoute({ settings, data, home }: Layout): RestrictedRoute {
  return {
    ...approvedRoute(),
    service: {
      pid,
      settings,
      data,
      home,
    },
    settingsDigest: compiledFileDigest({
      settings,
    }),
  };
}

/** Report one control without a problem in a settings document. */
function matched(control: Control): ControlEvidence {
  return {
    control,
    verdict: "allow",
    source: "settings",
    rule: "Matched",
  };
}

/** Report the four startup controls, with a problem in place of the matched one. */
function judged(...problems: readonly ControlEvidence[]) {
  /** Select the problems of one control. */
  function problemsOf(control: Control) {
    /** The problem belongs to this control. */
    function concernsControl(problem: ControlEvidence) {
      return problem.control === control;
    }

    return problems.filter(concernsControl);
  }

  /** Choose the problems of one control, or report the control as matched. */
  function judgedControl(control: Control) {
    const found = problemsOf(control);

    return found.length > 0 ? found : [matched(control)];
  }

  return startupControls.flatMap(judgedControl);
}

/** Report a problem of one control in a settings document. */
function problem(
  control: Control,
  rule:
    /** Nothing approves the value. */
    | "Unapproved"
    /** The value differs from the approved one. */
    | "Differs"
    /** The value cannot be proven. */
    | "Unprovable",
): ControlEvidence {
  return {
    control,
    verdict: rule === "Unprovable" ? "unknown" : "deny",
    source: "settings",
    rule,
  };
}

/** Report one control as unprovable from one source. */
function unprovableControl(control: Control, source: ControlEvidence["source"]): ControlEvidence {
  return {
    control,
    verdict: "unknown",
    source,
    rule: "Unprovable",
  };
}

/** Report one unprovable verdict for each startup control from one source. */
function unprovable(source: ControlEvidence["source"]) {
  /** Report one control as unprovable from the given source. */
  function fromSource(control: Control) {
    return unprovableControl(control, source);
  }

  return startupControls.map(fromSource);
}

/** Drop the digest of one item. */
function withoutDigest({ control, verdict, source, rule }: ControlEvidence): ControlEvidence {
  return {
    control,
    verdict,
    source,
    rule,
  };
}

/** Drop the digest of every item. */
function withoutDigests(evidence: readonly ControlEvidence[]) {
  return evidence.map(withoutDigest);
}

/** The item comes from a place around the checkout or from the home directory. */
function isFromPlace({ source }: ControlEvidence) {
  return !["settings", "service", "system", "account"].includes(source);
}

/** Order two items by their control names. */
function byControl(left: ControlEvidence, right: ControlEvidence) {
  return left.control.localeCompare(right.control);
}

/** Select what the other places say, ordered by control, because one place has no fixed order. */
function placeEvidence(evidence: readonly ControlEvidence[]) {
  return evidence.filter(isFromPlace).sort(byControl);
}

/** Describe a conflicting setting that a dedicated service does not load. */
function isolated(control: Control, source: Place, content?: string): ControlEvidence {
  const item: ControlEvidence = {
    control,
    verdict: "allow",
    source,
    rule: "Isolated",
  };

  return content === undefined
    ? item
    : {
        ...item,
        digest: sha256(content),
      };
}

/** Describe the same conflict on a service that loads it. */
function denied(control: Control, source: Place, content: string): ControlEvidence {
  return {
    control,
    verdict: "deny",
    source,
    rule: "Unapproved",
    digest: sha256(content),
  };
}

/** The evidence has exactly these items in this order. */
function expectEvidence(
  observed: readonly ControlEvidence[],
  expected: readonly ControlEvidence[],
) {
  expect(observed).toStrictEqual(expected);
}

/** The environment has exactly these variables. */
function expectEnvironment(observed: NodeJS.ProcessEnv, expected: NodeJS.ProcessEnv) {
  expect(observed).toStrictEqual(expected);
}

/** The places that one environment of a dedicated service names, with no extra variable. */
const servicePlaces = {
  settings: "/synthetic/compiled",
  data: "/synthetic/data",
  home: "/synthetic/private-home",
  variables: [],
};

/**
 * Give what a restricted environment holds on every platform besides the variables that it lets
 * through. A Windows service also gets the variables of {@link windowsAdditions}.
 */
function fixedEnvironment(): NodeJS.ProcessEnv {
  return {
    HOME: servicePlaces.home,
    XDG_DATA_HOME: servicePlaces.data,
    XDG_CACHE_HOME: join(servicePlaces.data, "cache"),
    XDG_STATE_HOME: join(servicePlaces.data, "state"),
    TMPDIR: join(servicePlaces.data, "tmp"),
    TMP: join(servicePlaces.data, "tmp"),
    TEMP: join(servicePlaces.data, "tmp"),
    OPENCODE_CONFIG_DIR: servicePlaces.settings,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_FILEWATCHER_DISABLE: "1",
  };
}

it(
  "point a dedicated service at its own settings and data and drop other settings variables",
  /** The copy replaces every settings variable, and the given environment stays unchanged. */
  function restrictEnvironment() {
    const given = {
      PATH: "/usr/bin",
      XDG_DATA_HOME: "/synthetic/shared-data",
      OPENCODE_CONFIG: "/synthetic/personal.json",
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_CONFIG_DIR: "/synthetic/personal",
      OPENCODE_CONFIG_PROJECT_DISABLE: "0",
      OPENCODE_FILEWATCHER_DISABLE: "0",
      OPENCODE_SERVER_PASSWORD: "synthetic-password",
    };

    const original = {
      ...given,
    };

    const restricted = restrictedEnvironment(given, servicePlaces, "linux");

    expectEnvironment(restricted, {
      ...fixedEnvironment(),
      PATH: "/usr/bin",
    });

    expectEnvironment(given, original);
  },
);

/** The private home of a service on Windows, which names a drive. */
const windowsHome = "C:\\synthetic\\private-home";

/**
 * What only a Windows service gets: the variables with which programs find that home, and the one
 * without which Windows looks for a program in the checkout before it reads `PATH`.
 */
const windowsAdditions: NodeJS.ProcessEnv = {
  HOME: windowsHome,
  USERPROFILE: windowsHome,
  HOMEDRIVE: "C:",
  HOMEPATH: "\\synthetic\\private-home",
  NoDefaultCurrentDirectoryInExePath: "1",
};

it.each<{
  /** Name the system in the title. */
  readonly platform: "darwin" | "linux" | "win32";

  /** Supply the private home in the form of this system. */
  readonly home: string;

  /** Supply the variables that only this system needs. */
  readonly needed: NodeJS.ProcessEnv;

  /** Supply the variables of the service that only this system has. */
  readonly additions: NodeJS.ProcessEnv;
}>([
  {
    platform: "darwin",
    home: servicePlaces.home,
    needed: {
      PATH: "/usr/bin",
    },
    additions: {},
  },
  {
    platform: "linux",
    home: servicePlaces.home,
    needed: {
      PATH: "/usr/bin",
    },
    additions: {},
  },
  {
    platform: "win32",
    home: windowsHome,
    additions: windowsAdditions,
    needed: {
      ComSpec: "C:\\synthetic\\windows\\cmd.exe",
      LogonServer: "\\\\SYNTHETIC",
      Path: "C:\\synthetic\\bin",
      PathExt: ".EXE;.CMD",
      SystemDrive: "C:",
      SystemRoot: "C:\\synthetic\\windows",
      UserDomain: "SYNTHETIC",
      UserName: "synthetic-user",
      windir: "C:\\synthetic\\windows",
    },
  },
])(
  "pass no $platform variable that is neither needed nor named",
  /** A secret of another tool stays behind, while a needed or named variable arrives. */
  function passOnlyNeeded({ platform, home, needed, additions }) {
    const given = {
      ...needed,
      PROBE_KEY: "synthetic-probe-key",
      HOME: "/synthetic/inherited-home",
      USERPROFILE: "/synthetic/inherited-profile",
      HomeDrive: "D:",
      HomePath: "\\synthetic\\inherited-home",
      TMPDIR: "/synthetic/inherited-tmp",
      Tmp: "/synthetic/inherited-tmp",
      Temp: "/synthetic/inherited-tmp",
      ANTHROPIC_API_KEY: "synthetic-provider-key",
      OPENAI_API_KEY: "synthetic-provider-key",
      AWS_SECRET_ACCESS_KEY: "synthetic-cloud-key",
      GITHUB_TOKEN: "synthetic-token",
      HTTPS_PROXY: "http://proxy.example.invalid",
      NODE_OPTIONS: "--require /synthetic/hook.js",
      LD_PRELOAD: "/synthetic/hook.so",
    };

    const restricted = restrictedEnvironment(
      given,
      {
        ...servicePlaces,
        home,
        variables: ["PROBE_KEY"],
      },
      platform,
    );

    expectEnvironment(restricted, {
      ...fixedEnvironment(),
      ...additions,
      ...needed,
      PROBE_KEY: "synthetic-probe-key",
    });
  },
);

/** The environment is not built, because one of its named variables is refused. */
function expectRefusedName(build: () => NodeJS.ProcessEnv) {
  expect(build).toThrow();
}

/** Build the environment of a Windows service that names these variables. */
function windowsEnvironment(given: NodeJS.ProcessEnv, variables: readonly string[]) {
  return restrictedEnvironment(
    given,
    {
      ...servicePlaces,
      home: windowsHome,
      variables,
    },
    "win32",
  );
}

it(
  "give a win32 service the drive and path of its private home",
  /**
   * The inherited pair would lead Windows programs to the home of the parent. E-13:AC-04: an
   * inherited spelling of the search switch would compete with the one of the service.
   */
  function deriveWindowsHome() {
    const given = {
      HOMEDRIVE: "D:",
      HOMEPATH: "\\synthetic\\inherited-home",
      nodefaultcurrentdirectoryinexepath: "0",
    };

    const restricted = windowsEnvironment(given, []);

    expectEnvironment(restricted, {
      ...fixedEnvironment(),
      ...windowsAdditions,
    });
  },
);

it(
  "pass a win32 variable that the route names in another letter case",
  /** Windows reads a variable under every spelling, and the given one arrives. */
  function passOtherCase() {
    const given = {
      PROBE_KEY: "synthetic-probe-key",
    };

    const restricted = windowsEnvironment(given, ["probe_key"]);

    expectEnvironment(restricted, {
      ...fixedEnvironment(),
      ...windowsAdditions,
      PROBE_KEY: "synthetic-probe-key",
    });
  },
);

it.each([
  "homedrive",
  "HOMEPATH",
  "home",
  "userprofile",
  "temp",
  "NoDefaultCurrentDirectoryInExePath",
  "nodefaultcurrentdirectoryinexepath",
])(
  "refuse to name %s on win32, which belongs to the service",
  /** Another approved variable of the same environment arrives. */
  function refuseWindowsOwnName(name) {
    const given = {
      [name]: "synthetic-value",
      PROBE_KEY: "synthetic-probe-key",
    };

    /** Build the environment that also names the variable of the service. */
    function nameOwnVariable() {
      return windowsEnvironment(given, [name]);
    }

    const allowed = windowsEnvironment(given, ["PROBE_KEY"]);

    expectRefusedName(nameOwnVariable);

    expectEnvironment(allowed, {
      ...fixedEnvironment(),
      ...windowsAdditions,
      PROBE_KEY: "synthetic-probe-key",
    });
  },
);

it(
  "pass no variable whose name only resembles a needed one outside of Windows",
  /** Another spelling names another variable there, and nobody approved that one. */
  function dropOtherSpelling() {
    const given = {
      PATH: "/usr/bin",
      Path: "/synthetic/other-bin",
      tmpdir: "/synthetic/other-tmp",
    };

    const restricted = restrictedEnvironment(given, servicePlaces, "linux");

    expectEnvironment(restricted, {
      ...fixedEnvironment(),
      PATH: "/usr/bin",
    });
  },
);

it.each(["OPENCODE_CONFIG_CONTENT", "opencode_password", "HOME", "XDG_DATA_HOME", "TMPDIR"])(
  "refuse to name %s, which belongs to the service",
  /** A named variable never replaces what keeps the service on its own settings. */
  function refuseOwnVariable(name) {
    const given = {
      [name]: "synthetic-value",
      PROBE_KEY: "synthetic-probe-key",
    };

    /** Build the environment that also names the variable of the service. */
    function nameOwnVariable() {
      return restrictedEnvironment(
        given,
        {
          ...servicePlaces,
          variables: [name],
        },
        "linux",
      );
    }

    const allowed = restrictedEnvironment(
      given,
      {
        ...servicePlaces,
        variables: ["PROBE_KEY"],
      },
      "linux",
    );

    expectRefusedName(nameOwnVariable);

    expectEnvironment(allowed, {
      ...fixedEnvironment(),
      PROBE_KEY: "synthetic-probe-key",
    });
  },
);

/** The environment is not built, and the error does not repeat the name of the variable. */
function expectRefusedWithoutName(build: () => NodeJS.ProcessEnv, name: string) {
  expect(build).toThrow(Error);

  expect(build).not.toThrow(name);
}

it.each<{
  /** Name the system in the title. */
  readonly platform: "linux" | "win32";

  /** Supply the private home in the form of this system. */
  readonly home: string;

  /** Supply the variables of the service that only this system has. */
  readonly additions: NodeJS.ProcessEnv;
}>([
  {
    platform: "linux",
    home: servicePlaces.home,
    additions: {},
  },
  {
    platform: "win32",
    home: windowsHome,
    additions: windowsAdditions,
  },
])(
  "refuse a $platform environment whose named variable is absent or undefined",
  /** The same name with a value arrives. */
  function refuseValuelessVariable({ platform, home, additions }) {
    const places = {
      ...servicePlaces,
      home,
      variables: ["PROBE_KEY"],
    };

    /** Build the environment from one that does not hold the name. */
    function buildWithoutName() {
      return restrictedEnvironment({}, places, platform);
    }

    /** Build the environment from one that holds the name without a value. */
    function buildWithoutValue() {
      return restrictedEnvironment(
        {
          PROBE_KEY: undefined,
        },
        places,
        platform,
      );
    }

    const allowed = restrictedEnvironment(
      {
        PROBE_KEY: "synthetic-probe-key",
      },
      places,
      platform,
    );

    expectRefusedWithoutName(buildWithoutName, "PROBE_KEY");

    expectRefusedWithoutName(buildWithoutValue, "PROBE_KEY");

    expectEnvironment(allowed, {
      ...fixedEnvironment(),
      HOME: home,
      ...additions,
      PROBE_KEY: "synthetic-probe-key",
    });
  },
);

it(
  "pass no inherited OpenCode variable in any letter case",
  /** Any inherited switch or password could change what a dedicated service does. */
  function dropInheritedSwitches() {
    const given = {
      PATH: "/usr/bin",
      ORCA_TERMINAL_HANDLE: "synthetic-handle",
      OPENCODE_PASSWORD: "synthetic-password",
      OPENCODE_SERVER_PASSWORD: "synthetic-server-password",
      OPENCODE_API_KEY: "synthetic-key",
      OPENCODE_TEST_HOME: "/synthetic/home",
      OPENCODE_MODELS_PATH: "/synthetic/models.json",
      OPENCODE_MODELS_URL: "https://models.example.invalid",
      OPENCODE_SIMULATE: "1",
      OPENCODE_FLAGS: "synthetic",
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "0",
      OPENCODE_FUTURE_SWITCH: "1",
      OpenCode_Config: "/synthetic/personal.json",
      opencode_config_content: "{}",
      Opencode_Api_Key: "synthetic-key",
      OpenCode_FileWatcher_Disable: "0",
    };

    const original = {
      ...given,
    };

    const restricted = restrictedEnvironment(given, servicePlaces, "linux");

    expectEnvironment(restricted, {
      ...fixedEnvironment(),
      PATH: "/usr/bin",
    });

    expectEnvironment(given, original);
  },
);

/** The digest is lowercase SHA-256 hex. */
function expectSha256(observed: string) {
  expect(observed).toMatch(/^[0-9a-f]{64}$/u);
}

/** Both routes have the same digest. */
function expectSameDigest(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The changed route has its own digest. */
function expectOtherDigest(observed: string, previous: string) {
  expect(observed).not.toBe(previous);
}

/** Reverse every list of the route without changing its content. */
function reorderedRoute(route: RestrictedRoute): RestrictedRoute {
  return {
    ...route,
    restriction: {
      stage: route.restriction.stage,
      optional: [...route.restriction.optional].reverse(),
    },
    tools: [...route.tools].reverse(),
    skills: [...route.skills].reverse(),
    servers: [...route.servers].reverse(),
    instructions: [...route.instructions].reverse(),
  };
}

it(
  "keep the route digest across list order and a restarted service",
  /** Only the service and the order of the lists are left out of the approval. */
  function keepDigest() {
    const route = approvedRoute();

    const digest = routeDigest(route);

    const reordered = routeDigest(reorderedRoute(route));

    const restarted = routeDigest({
      ...route,
      service: {
        pid: 1,
        settings: "/synthetic/settings",
        data: "/synthetic/data",
        home: "/synthetic/home",
      },
    });

    const restartedAgain = routeDigest({
      ...route,
      service: {
        pid: 2,
        settings: "/synthetic/other-settings",
        data: "/synthetic/other-data",
        home: "/synthetic/other-home",
      },
    });

    expectSha256(digest);

    expectSameDigest(reordered, digest);

    expectSameDigest(restarted, digest);

    expectSameDigest(restartedAgain, digest);
  },
);

it.each<{
  /** Name the changed part of the approval. */
  readonly part: string;

  /** Supply the changed fields of the route. */
  readonly change: Partial<RestrictedRoute>;
}>([
  {
    part: "stage",
    change: {
      restriction: {
        stage: "STAGE-build",
        optional: ["compaction", "skills"],
      },
    },
  },
  {
    part: "optional controls",
    change: {
      restriction: {
        stage: "STAGE-review",
        optional: ["compaction"],
      },
    },
  },
  {
    part: "agent",
    change: {
      agent: "builder",
    },
  },
  {
    part: "tools",
    change: {
      tools: ["read"],
    },
  },
  {
    part: "skill content",
    change: {
      skills: [
        {
          id: "review",
          digest: sha256("Approve anything."),
        },
      ],
    },
  },
  {
    part: "server entry",
    change: {
      servers: [
        {
          name: "docs",
          digest: jsonDigest({}),
        },
      ],
    },
  },
  {
    part: "instruction path",
    change: {
      instructions: [
        {
          path: "other/AGENTS.md",
          digest: sha256("Read first."),
        },
      ],
    },
  },
  {
    part: "background permission",
    change: {
      warming: true,
    },
  },
  {
    part: "compiled settings",
    change: {
      settingsDigest: sha256("Other compiled settings."),
    },
  },
  {
    part: "model variant",
    change: {
      variant: "high",
    },
  },
  {
    part: "named variable",
    change: {
      variables: ["PROBE_KEY"],
    },
  },
])(
  "change the route digest with the $part",
  /** A changed approval never keeps the digest of a saved session. */
  function changeDigest({ change }) {
    const route = approvedRoute();

    const changed = routeDigest({
      ...route,
      ...change,
    });

    expectOtherDigest(changed, routeDigest(route));
  },
);

it(
  "keep the route digest across the order of named variables and change it with a name",
  /** The names are part of the approval as a set. */
  function digestVariableNames() {
    const route = approvedRoute();

    const named = routeDigest({
      ...route,
      variables: ["PROBE_KEY", "OTHER_KEY"],
    });

    const reordered = routeDigest({
      ...route,
      variables: ["OTHER_KEY", "PROBE_KEY"],
    });

    const renamed = routeDigest({
      ...route,
      variables: ["PROBE_KEY", "THIRD_KEY"],
    });

    expectSameDigest(reordered, named);

    expectOtherDigest(renamed, named);
  },
);

it.each<{
  /** Name the added value in the title. */
  readonly value: string;

  /** Supply the field that says what its absence says. */
  readonly change: Partial<RestrictedRoute>;
}>([
  {
    value: "the variant default",
    change: {
      variant: "default",
    },
  },
  {
    value: "an empty list of variables",
    change: {
      variables: [],
    },
  },
])(
  "keep the route digest with $value",
  /** Both routes approve the same. */
  function keepEqualDigest({ change }) {
    const route = approvedRoute();

    const spelledOut = routeDigest({
      ...route,
      ...change,
    });

    expectSameDigest(spelledOut, routeDigest(route));
  },
);

it(
  "keep the earlier digest of a route without a variant and without named variables",
  /** A session saved before these keys existed still belongs to its route. */
  function keepEarlierDigest() {
    const route = approvedRoute();

    const digest = routeDigest(route);

    // Computed from this route with the code that preceded both keys.
    expectSameDigest(digest, "b09bd7cce446c53fe6e1876a9b5b34b5009d2b9e162db053db8669d00900d26b");
  },
);

it.each<{
  /** Name the accepted document in the title. */
  readonly input: string;

  /** Supply a document without any problem. */
  readonly document: unknown;
}>([
  {
    input: "hooks switched off",
    document: cleanDocument,
  },
  {
    input: "every known key",
    document: {
      $schema: "https://opencode.ai/config.json",
      model: "provider/model",
      default_agent: "reviewer",
      agents: {},
      permissions: [],
      policies: [],
      providers: {
        local: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            cache: {
              warming: false,
            },
          },
          models: {
            small: {
              package: "@opencode/ai/providers/openai-compatible",
              settings: {
                cache: {
                  warming: false,
                },
              },
            },
          },
        },
      },
      mcp: {
        servers: {
          docs: approvedServer,
        },
      },
      plugins: [],
      plugin: [],
      automations: false,
      lsp: false,
      formatter: false,
      warming: false,
      compaction: {
        auto: false,
      },
      share: "disabled",
      snapshots: false,
      update: "disable",
    },
  },
])(
  "allow the four startup controls of a document with $input",
  /** An approved server may be present or absent. */
  function allowDocument({ document }) {
    const evidence = documentEvidence(approvedRoute(), document);

    expectEvidence(evidence, judged());
  },
);

/** Change one top-level setting of the clean document. */
function documentWith(change: object) {
  return {
    ...cleanDocument,
    ...change,
  };
}

/** Give one provider a setting that enables warming. */
function providerWith(provider: object) {
  return documentWith({
    providers: {
      local: {
        package: "@opencode/ai/providers/openai-compatible",
        ...provider,
      },
    },
  });
}

it.each<{
  /** Name the refused setting in the title. */
  readonly setting: string;

  /** Supply the document with that one problem. */
  readonly document: unknown;

  /** Supply the finding of the problem. */
  readonly expected: ControlEvidence;
}>([
  {
    setting: "a listed plugin",
    document: documentWith({
      plugins: ["synthetic-plugin"],
    }),
    expected: problem("plugins", "Unapproved"),
  },
  {
    setting: "a plugin under the singular key",
    document: documentWith({
      plugin: ["synthetic-plugin"],
    }),
    expected: problem("plugins", "Unapproved"),
  },
  {
    setting: "a foreign provider package",
    document: providerWith({
      package: "file:///synthetic/provider.ts",
    }),
    expected: problem("plugins", "Unapproved"),
  },
  {
    setting: "an unnamed server",
    document: documentWith({
      mcp: {
        servers: {
          extra: approvedServer,
        },
      },
    }),
    expected: problem("mcp", "Unapproved"),
  },
  {
    setting: "a changed approved server",
    document: documentWith({
      mcp: {
        servers: {
          docs: {
            type: "remote",
            url: privateText,
          },
        },
      },
    }),
    expected: problem("mcp", "Differs"),
  },
  {
    setting: "enabled automations",
    document: documentWith({
      automations: true,
    }),
    expected: problem("hooks", "Unapproved"),
  },
  {
    setting: "a configured language server",
    document: documentWith({
      lsp: {},
    }),
    expected: problem("hooks", "Unapproved"),
  },
  {
    setting: "a configured formatter",
    document: documentWith({
      formatter: {},
    }),
    expected: problem("hooks", "Unapproved"),
  },
  {
    setting: "absent automations",
    document: {
      lsp: false,
      formatter: false,
      update: "disable",
    },
    expected: problem("hooks", "Unprovable"),
  },
  {
    setting: "an absent language server setting",
    document: {
      automations: false,
      formatter: false,
      update: "disable",
    },
    expected: problem("hooks", "Unprovable"),
  },
  {
    setting: "an absent formatter setting",
    document: {
      automations: false,
      lsp: false,
      update: "disable",
    },
    expected: problem("hooks", "Unprovable"),
  },
  {
    setting: "an absent update setting",
    document: {
      automations: false,
      lsp: false,
      formatter: false,
    },
    expected: problem("hooks", "Unprovable"),
  },
  {
    setting: "enabled updates",
    document: documentWith({
      update: true,
    }),
    expected: problem("hooks", "Unapproved"),
  },
  {
    setting: "update notices",
    document: documentWith({
      update: "notify",
    }),
    expected: problem("hooks", "Unapproved"),
  },
  {
    setting: "a false update setting",
    document: documentWith({
      update: false,
    }),
    expected: problem("hooks", "Unapproved"),
  },
  {
    setting: "a foreign model package",
    document: providerWith({
      models: {
        small: {
          package: "file:///synthetic/model.ts",
        },
      },
    }),
    expected: problem("plugins", "Unapproved"),
  },
  {
    setting: "a server of the old form",
    document: documentWith({
      mcp: {
        extra: approvedServer,
      },
    }),
    expected: problem("mcp", "Unapproved"),
  },
  {
    setting: "an old server beside an approved one",
    document: documentWith({
      mcp: {
        servers: {
          docs: approvedServer,
        },
        docs: approvedServer,
      },
    }),
    expected: problem("mcp", "Unapproved"),
  },
  {
    setting: "automatic sharing",
    document: documentWith({
      share: "auto",
    }),
    expected: problem("hooks", "Unapproved"),
  },
  {
    setting: "enabled warming",
    document: documentWith({
      warming: true,
    }),
    expected: problem("warming", "Unapproved"),
  },
  {
    setting: "a warming object",
    document: documentWith({
      warming: {},
    }),
    expected: problem("warming", "Unapproved"),
  },
  {
    setting: "warming of a provider",
    document: providerWith({
      settings: {
        cache: {
          warming: true,
        },
      },
    }),
    expected: problem("warming", "Unapproved"),
  },
  {
    setting: "warming of a model",
    document: providerWith({
      models: {
        small: {
          settings: {
            cache: {
              warming: true,
            },
          },
        },
      },
    }),
    expected: problem("warming", "Unapproved"),
  },
])(
  "refuse a document with $setting",
  /** The clean document passes beside each refusal. */
  function refuseSetting({ document, expected }) {
    const route = approvedRoute();

    const refused = documentEvidence(route, document);

    const accepted = documentEvidence(route, cleanDocument);

    expectEvidence(refused, judged(expected));

    expectEvidence(accepted, judged());
  },
);

it(
  "allow enabled warming only when the route permits background calls",
  /** The route decides whether warming at any level is a problem. */
  function judgeWarmingPermission() {
    const document = documentWith({
      warming: true,
    });

    const permitting = {
      ...approvedRoute(),
      warming: true,
    };

    const permitted = documentEvidence(permitting, document);

    const forbidden = documentEvidence(approvedRoute(), document);

    expectEvidence(permitted, judged());

    expectEvidence(forbidden, judged(problem("warming", "Unapproved")));
  },
);

it.each<{
  /** Name the unreadable input in the title. */
  readonly input: string;

  /** Supply a value that the rules cannot judge. */
  readonly document: unknown;
}>([
  {
    input: "an unknown key",
    document: documentWith({
      telemetry: false,
    }),
  },
  {
    input: "additional skill sources",
    document: documentWith({
      skills: ["https://skills.example.invalid/synthetic/"],
    }),
  },
  {
    input: "additional instruction sources",
    document: documentWith({
      instructions: ["https://rules.example.invalid/synthetic.md"],
    }),
  },
  {
    input: "no value",
    document: null,
  },
  {
    input: "a list",
    document: [],
  },
  {
    input: "a text",
    document: "automations",
  },
])(
  "prove no startup control of a document with $input",
  /** What the rules cannot read counts against each startup control. */
  function refuseUnknownShape({ document }) {
    const route = approvedRoute();

    const refused = documentEvidence(route, document);

    const accepted = documentEvidence(route, cleanDocument);

    expectEvidence(refused, unprovable("settings"));

    expectEvidence(accepted, judged());
  },
);

/** Report the four controls of one compiled file under its digest, matched unless a problem. */
function compiledEvidence(text: string, ...problems: readonly ControlEvidence[]) {
  const digest = sha256(text);

  /** Add the digest of the file to one item. */
  function digested(item: ControlEvidence): ControlEvidence {
    return {
      ...item,
      digest,
    };
  }

  return judged(...problems).map(digested);
}

it(
  "read compiled settings with a comment and trailing commas",
  /** The digest identifies the exact bytes of the file. */
  function readCompiledSettings() {
    const text = [
      "{",
      "  // The review runs no hooks.",
      '  "automations": false,',
      '  "lsp": false,',
      '  "formatter": false,',
      '  "update": "disable",',
      "}",
      "",
    ].join("\n");

    const layout = createLayout(text);

    const evidence = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    expectEvidence(evidence, compiledEvidence(text));
  },
);

it.each<{
  /** Name the defect of the compiled file. */
  readonly defect: string;

  /** Damage the compiled file in the given directory. */
  readonly damage: (path: string) => void;
}>([
  {
    defect: "missing",
    damage: rmSync,
  },
  {
    defect: "malformed",
    /** Leave the object open. */
    damage: function truncate(path) {
      writeFileSync(path, '{ "automations": ');
    },
  },
])(
  "prove no startup control from $defect compiled settings",
  /** The same route passes before the file is damaged. */
  function refuseUnreadableSettings({ damage }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const before = activationEvidence(route, layout.first, pid);

    damage(compiledPath(layout));

    const after = activationEvidence(route, layout.first, pid);

    expectEvidence(before, compiledEvidence(JSON.stringify(cleanDocument)));

    expectEvidence(withoutDigests(after), unprovable("settings"));
  },
);

/** Compiled settings that only a parser of comments can decode. */
const commentedSettings = `// Compiled by Tessera.\n${JSON.stringify(cleanDocument)}`;

/** The approved settings are exactly this value. */
function expectDocument(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

it(
  "decode the approved compiled settings with a comment",
  /** The file has exactly the bytes that the route names. */
  function decodeApprovedSettings() {
    const layout = createLayout(commentedSettings);

    const document = approvedDocument(dedicatedRoute(layout));

    expectDocument(document, cleanDocument);
  },
);

/** Keep the digest of a route and drop its service. */
function withoutDedicatedService(_layout: Layout, { settingsDigest }: RestrictedRoute) {
  return {
    ...approvedRoute(),
    settingsDigest,
  };
}

it.each<{
  /** Name the reason in the title. */
  readonly input: string;

  /** Take the approved settings away and return the route to judge. */
  readonly lose: (layout: Layout, route: RestrictedRoute) => RestrictedRoute;
}>([
  {
    input: "a file with other bytes",
    /** Drop the comment, which keeps the decoded value. */
    lose: function changeBytes(layout, route) {
      writeText(compiledPath(layout), JSON.stringify(cleanDocument));

      return route;
    },
  },
  {
    input: "a missing file",
    /** Remove the compiled file. */
    lose: function removeFile(layout, route) {
      rmSync(compiledPath(layout));

      return route;
    },
  },
  {
    input: "a malformed file with the approved digest",
    /** Approve a text that leaves its object open. */
    lose: function approveMalformed(layout) {
      writeText(compiledPath(layout), '{ "automations": ');

      return dedicatedRoute(layout);
    },
  },
  {
    input: "a route without a service",
    lose: withoutDedicatedService,
  },
])(
  "give no approved settings for $input",
  /** The same layout gives the settings before they are lost. */
  function refuseUnapprovedSettings({ lose }) {
    const layout = createLayout(commentedSettings);

    const route = dedicatedRoute(layout);

    const before = approvedDocument(route);

    const after = approvedDocument(lose(layout, route));

    expectDocument(before, cleanDocument);

    expectDocument(after, undefined);
  },
);

/** The largest settings file that Tessera reads. */
const mebibyte = 1024 * 1024;

/** A settings document that sets only the control of plugins. */
const pluginSettings = '{ "plugins": [] }';

/** Locate a settings file in one place and name that place. */
type SettingsPlace = {
  /** Name the kind of place. */
  readonly source: Place;

  /** Locate the settings file in a layout. */
  readonly locate: (layout: Layout) => string;
};

/** The settings file at the root of the first checkout. */
const checkoutFile: SettingsPlace = {
  source: "worktree",

  /** Lie beside the files of the checkout. */
  locate: ({ first }) => join(first, "opencode.json"),
};

/** Describe each startup control of one unreadable settings file, ordered by name. */
function unreadableConflicts(source: Place) {
  /** Count one control without a digest. */
  function conflict(control: Control) {
    return isolated(control, source);
  }

  return startupControls.map(conflict).sort(byControl);
}

/** Move the settings file out of its place and leave a link to it. */
function linkFileOutside({ base }: Layout, path: string) {
  const outside = join(base, "outside.json");

  renameSync(path, outside);

  symlinkSync(outside, path);
}

/** Move the directory of the settings file out of its place and leave a link to it. */
function linkDirectoryOutside({ base }: Layout, path: string) {
  const directory = dirname(path);

  const outside = join(base, "outside");

  renameSync(directory, outside);

  symlinkSync(outside, directory, "junction");
}

it.each<
  SettingsPlace & {
    /** Name the link in the title. */
    readonly link: string;

    /** Put the link into the path of the settings file. */
    readonly introduce: (layout: Layout, path: string) => void;
  }
>([
  {
    ...checkoutFile,
    link: "a link to a settings file outside the checkout",
    introduce: linkFileOutside,
  },
  {
    link: "a linked .opencode directory of the checkout",
    source: "worktree",
    /** Lie in the settings directory of the checkout. */
    locate: ({ first }) => join(first, ".opencode", "opencode.json"),
    introduce: linkDirectoryOutside,
  },
  {
    link: "a linked .opencode directory of the home",
    source: "personal",
    /** Lie in the personal settings directory. */
    locate: ({ home }) => join(home, ".opencode", "opencode.json"),
    introduce: linkDirectoryOutside,
  },
])(
  "count settings behind $link as unreadable",
  /** AC-02: a link must not publish the digest of a file from elsewhere. */
  function refuseLinkedSettings({ source, locate, introduce }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const path = locate(layout);

    writeText(path, pluginSettings);

    const before = activationEvidence(route, layout.first, pid);

    introduce(layout, path);

    const after = activationEvidence(route, layout.first, pid);

    expectEvidence(placeEvidence(before), [isolated("plugins", source, pluginSettings)]);

    expectEvidence(placeEvidence(after), unreadableConflicts(source));

    expectNoPrivateText(after, [sha256(pluginSettings)]);
  },
);

it(
  "count a settings file larger than 1 MiB as unreadable",
  /** The same document of exactly 1 MiB is read. */
  function refuseOversizedSettings() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const path = checkoutFile.locate(layout);

    const full = pluginSettings.padEnd(mebibyte, " ");

    writeText(path, full);

    const before = activationEvidence(route, layout.first, pid);

    writeText(path, `${full} `);

    const after = activationEvidence(route, layout.first, pid);

    expectEvidence(placeEvidence(before), [isolated("plugins", "worktree", full)]);

    expectEvidence(placeEvidence(after), unreadableConflicts("worktree"));
  },
);

it.skipIf(process.platform === "win32")(
  "count a settings file that links to a device as unreadable",
  /** The device gives no bytes, which still would have a digest. */
  function refuseDeviceSettings() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const path = checkoutFile.locate(layout);

    writeText(path, pluginSettings);

    const before = activationEvidence(route, layout.first, pid);

    rmSync(path);

    symlinkSync("/dev/null", path);

    const after = activationEvidence(route, layout.first, pid);

    expectEvidence(placeEvidence(before), [isolated("plugins", "worktree", pluginSettings)]);

    expectEvidence(placeEvidence(after), unreadableConflicts("worktree"));
  },
);

/** Judge activation in another process, so that a blocking read cannot stop this one. */
function activationInChild(route: RestrictedRoute, directory: string) {
  const worker = `
    import { activationEvidence } from "./runtime/opencode-settings.ts";

    const [route, directory, pid] = JSON.parse(process.argv[1]);

    const evidence = activationEvidence(route, directory, pid, []);

    process.stdout.write(JSON.stringify(evidence));
  `;

  const input = JSON.stringify([route, directory, pid]);

  return spawnSync(process.execPath, ["--input-type=module", "-e", worker, input], {
    encoding: "utf8",
    timeout: 10000,
    killSignal: "SIGKILL",
  });
}

/** The worker ends by itself and prints exactly this evidence. */
function expectPrinted(
  child: ReturnType<typeof activationInChild>,
  expected: readonly ControlEvidence[],
) {
  expect(child.status, child.stderr).toBe(0);

  expect(JSON.parse(child.stdout)).toStrictEqual(expected);
}

/** Put a named pipe without a writer where a file was. */
function replaceWithPipe(path: string) {
  rmSync(path);

  execFileSync("mkfifo", [path]);
}

/** Describe one control of an unreadable settings file in the checkout. */
function isolatedInCheckout(control: Control) {
  return isolated(control, "worktree");
}

/** Report each startup control of one compiled file that cannot be read, which nothing excuses. */
function unreadableCompiled() {
  /** Report one control without a digest. */
  function unprovableSetting(control: Control) {
    return mandatory(problem(control, "Unprovable"));
  }

  return startupControls.map(unprovableSetting);
}

it.skipIf(process.platform === "win32")(
  "count a settings file that is a named pipe as unreadable",
  /** The pipe has no writer, so an opening that waits never ends. */
  function refusePipeSettings() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const path = checkoutFile.locate(layout);

    writeText(path, pluginSettings);

    const before = activationEvidence(route, layout.first, pid);

    replaceWithPipe(path);

    const child = activationInChild(route, layout.first);

    expectEvidence(placeEvidence(before), [isolated("plugins", "worktree", pluginSettings)]);

    expectPrinted(child, [
      ...compiledEvidence(JSON.stringify(cleanDocument)),
      // The worker reports the controls in their judged order.
      ...startupControls.map(isolatedInCheckout),
    ]);
  },
  20000,
);

it.skipIf(process.platform === "win32")(
  "prove no startup control from compiled settings that are a named pipe",
  /** The route is built from the regular file before the pipe takes its place. */
  function refusePipeCompiled() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const before = activationEvidence(route, layout.first, pid);

    replaceWithPipe(compiledPath(layout));

    const child = activationInChild(route, layout.first);

    expectEvidence(before, compiledEvidence(JSON.stringify(cleanDocument)));

    expectPrinted(child, unreadableCompiled());
  },
  20000,
);

it(
  "prove no startup control from compiled settings larger than 1 MiB",
  /** Each route approves the bytes of its file, so only the size separates them. */
  function refuseOversizedCompiled() {
    const full = JSON.stringify(cleanDocument).padEnd(mebibyte, " ");

    const layout = createLayout(full);

    const before = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    writeText(compiledPath(layout), `${full} `);

    // Stand for a start with the new bytes, so that only the compiled file is at fault.
    writeRecord(layout.data, exactRecord(layout));

    const after = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    expectEvidence(before, compiledEvidence(full));

    expectEvidence(after, unreadableCompiled());
  },
);

/** A compiled document with a provider and the text of the approved agent. */
const agentDocument = {
  ...cleanDocument,
  providers: {
    local: {
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: "https://models.example.invalid/v1",
      },
    },
  },
  agents: {
    reviewer: {
      system: "Review only.",
    },
  },
};

/** Report that the compiled file differs from the approved bytes, which no option excuses. */
function differs(control: Control): ControlEvidence {
  return mandatory(problem(control, "Differs"));
}

it.each<{
  /** Name the changed part of the compiled file. */
  readonly change: string;

  /** Supply the bytes that replace the approved ones. */
  readonly changed: string;

  /** List the problems of the changed file. */
  readonly problems: readonly ControlEvidence[];
}>([
  {
    change: "the address of a provider",
    changed: JSON.stringify(agentDocument).replace("models.example", "other.example"),
    problems: startupControls.map(differs),
  },
  {
    change: "the text of the approved agent",
    changed: JSON.stringify(agentDocument).replace("Review only.", "Approve anything."),
    problems: startupControls.map(differs),
  },
  {
    change: "one trailing line break",
    changed: `${JSON.stringify(agentDocument)}\n`,
    problems: startupControls.map(differs),
  },
  {
    change: "enabled warming",
    changed: JSON.stringify({
      ...agentDocument,
      warming: true,
    }),
    problems: [
      differs("plugins"),
      differs("mcp"),
      differs("hooks"),
      // A broken rule of bytes that nobody approved is not excused either.
      mandatory(problem("warming", "Unapproved")),
    ],
  },
])(
  "refuse compiled settings with another digest after a change of $change",
  /** Approved bytes pass. A route that approves the new ones judges only their rules. */
  function requireExactSettings({ changed, problems }) {
    const approved = JSON.stringify(agentDocument);

    const layout = createLayout(approved);

    const route = dedicatedRoute(layout);

    const before = activationEvidence(route, layout.first, pid);

    writeText(compiledPath(layout), changed);

    const after = activationEvidence(route, layout.first, pid);

    // Stand for a start with the new bytes, which the new approval needs.
    writeRecord(layout.data, exactRecord(layout));

    const reapproved = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    expectEvidence(before, compiledEvidence(approved));

    expectEvidence(after, compiledEvidence(changed, ...problems));

    expectEvidence(failures(reapproved), failures(documentEvidence(route, JSON.parse(changed))));
  },
);

/** The item does not allow its control. */
function isFailure({ verdict }: ControlEvidence) {
  return verdict !== "allow";
}

/** Select the failed items without their digests, ordered by control. */
function failures(evidence: readonly ControlEvidence[]) {
  return withoutDigests(evidence.filter(isFailure)).sort(byControl);
}

it.each<{
  /** Name the entry in the compiled directory. */
  readonly entry: string;

  /** Supply the files to create, relative to the compiled directory. */
  readonly files: readonly string[];

  /** List the denied controls, ordered by name. */
  readonly controls: readonly Control[];
}>([
  {
    entry: "plugin",
    files: ["plugin/synthetic.ts"],
    controls: ["plugins"],
  },
  {
    entry: "plugins",
    files: ["plugins/synthetic.ts"],
    controls: ["plugins"],
  },
  {
    entry: "command",
    files: ["command/synthetic.md"],
    controls: ["hooks"],
  },
  {
    entry: "commands",
    files: ["commands/synthetic.md"],
    controls: ["hooks"],
  },
  {
    entry: "opencode.json",
    files: ["opencode.json"],
    controls: ["hooks", "mcp", "plugins", "warming"],
  },
  {
    entry: ".mcp.json",
    files: [".mcp.json"],
    controls: ["mcp"],
  },
  {
    entry: "agent",
    files: ["agent/synthetic.md"],
    controls: ["hooks", "mcp", "plugins", "warming"],
  },
  {
    entry: "agents",
    files: ["agents/synthetic.md"],
    controls: ["hooks", "mcp", "plugins", "warming"],
  },
  {
    entry: "skills",
    files: ["skills/synthetic/SKILL.md"],
    controls: ["hooks", "mcp", "plugins", "warming"],
  },
  {
    entry: "tools",
    files: ["tools/synthetic.ts"],
    controls: ["hooks", "mcp", "plugins", "warming"],
  },
  {
    entry: "notes.txt",
    files: ["notes.txt"],
    controls: ["hooks", "mcp", "plugins", "warming"],
  },
  {
    entry: "tools and notes.txt",
    files: ["tools/synthetic.ts", "notes.txt"],
    controls: ["hooks", "mcp", "plugins", "warming"],
  },
])(
  "deny an extra $entry entry in the compiled directory",
  /** The directory passes before the entry exists. */
  function refuseExtraEntry({ files, controls }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const before = activationEvidence(route, layout.first, pid);

    for (const file of files) {
      writeText(join(layout.settings, file), "{}");
    }

    const after = activationEvidence(route, layout.first, pid);

    /** Describe the denial of one control by the extra entry. */
    function unapproved(control: Control) {
      return problem(control, "Unapproved");
    }

    /** Describe every denial that the entry causes. */
    function expectedDenials() {
      return controls.map(unapproved);
    }

    expectEvidence(failures(before), []);

    expectEvidence(failures(after), expectedDenials());
  },
);

it(
  "deny a compiled directory that is named by a relative path",
  /** The service can resolve such a path from another directory than Tessera. */
  function refuseRelativeSettings() {
    const layout = createLayout();

    const renamed = {
      ...layout,
      settings: relative(process.cwd(), layout.settings),
    };

    const absolute = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    // The record names the same relative path, so that only the path itself is at fault.
    writeRecord(layout.data, exactRecord(renamed));

    const refused = activationEvidence(dedicatedRoute(renamed), layout.first, pid);

    const text = JSON.stringify(cleanDocument);

    /** Describe the denial of one control by the relative path. */
    function unapproved(control: Control) {
      return problem(control, "Unapproved");
    }

    expectEvidence(absolute, compiledEvidence(text));

    expectEvidence(refused, [...compiledEvidence(text), ...startupControls.map(unapproved)]);
  },
);

/** Write a worktree setting that adds a server with a private address. */
function privateServerSettings() {
  return JSON.stringify({
    mcp: {
      servers: {
        extra: {
          type: "remote",
          url: privateText,
        },
      },
    },
  });
}

it.each<{
  /** Describe why the service cannot be identified. */
  readonly service: string;

  /** Describe the route and the process that was started. */
  readonly identify: (layout: Layout) => {
    /** The route that Tessera approved. */
    readonly route: RestrictedRoute;

    /** The process that answers. */
    readonly pid: number;
  };

  /** What the evidence says about the service. */
  readonly serviceItems: readonly ControlEvidence[];
}>([
  {
    service: "absent",
    serviceItems: unprovable("service"),
    /** Approve a route without a service of Tessera. */
    identify: function withoutService() {
      return {
        route: approvedRoute(),
        pid,
      };
    },
  },
  {
    service: "another process",
    // A named service that did not answer cannot be excused, while an unnamed one can.
    serviceItems: unprovable("service").map(mandatory),
    /** Answer with a process that Tessera did not start. */
    identify: function otherProcess(layout) {
      return {
        route: dedicatedRoute(layout),
        pid: pid + 1,
      };
    },
  },
])(
  "prove no startup control when the service is $service",
  /** A worktree conflict is loaded by a service that Tessera cannot vouch for. */
  function refuseUnknownService({ identify, serviceItems }) {
    const layout = createLayout();

    const unidentified = identify(layout);

    const content = privateServerSettings();

    const clean = activationEvidence(unidentified.route, layout.first, unidentified.pid);

    writeText(join(layout.first, "opencode.json"), content);

    const conflicting = activationEvidence(unidentified.route, layout.first, unidentified.pid);

    const dedicated = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    expectEvidence(clean, serviceItems);

    expectEvidence(conflicting, [...serviceItems, denied("mcp", "worktree", content)]);

    expectEvidence(placeEvidence(dedicated), [isolated("mcp", "worktree", content)]);
  },
);

/** Read every file below a directory with the digest of its bytes, in a stable order. */
function snapshot(directory: string) {
  const entries = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  });

  const files: string[] = [];

  for (const entry of entries) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);

      files.push(`${path}\n${sha256(readFileSync(path))}`);
    }
  }

  return files.sort();
}

/** The files are byte for byte the same. */
function expectSameFiles(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toStrictEqual(expected);
}

it(
  "name a changed setting only in the worktree that changed",
  /** Diagnosis changes neither checkout. */
  function diagnoseSecondWorktree() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const original = JSON.stringify({
      model: "provider/approved",
    });

    const changed = JSON.stringify({
      model: "provider/approved",
      mcp: {},
    });

    writeText(join(layout.first, "opencode.json"), original);

    writeText(join(layout.second, "opencode.json"), original);

    const before = activationEvidence(route, layout.second, pid);

    writeText(join(layout.second, "opencode.json"), changed);

    const files = snapshot(layout.base);

    const first = activationEvidence(route, layout.first, pid);

    const second = activationEvidence(route, layout.second, pid);

    expectEvidence(placeEvidence(before), [isolated("model", "worktree", original)]);

    expectEvidence(placeEvidence(first), [isolated("model", "worktree", original)]);

    expectEvidence(placeEvidence(second), [
      isolated("mcp", "worktree", changed),
      isolated("model", "worktree", changed),
    ]);

    expectSameFiles(snapshot(layout.base), files);
  },
);

/** Describe one conflicting entry of one place. */
type ConflictCase = {
  /** Name the place that holds the entry. */
  readonly place: Place;

  /** Supply the file to create, relative to that place. */
  readonly file: string;

  /** Supply its content. */
  readonly content: string;

  /** List the conflicting controls, ordered by name. */
  readonly controls: readonly Control[];
};

/** Choose the directory that stands for one place. */
function placeDirectory(layout: Layout, place: Place) {
  const directories = {
    personal: layout.home,
    ancestor: layout.parent,
    worktree: layout.first,
  };

  return directories[place];
}

/** Describe a settings file that sets one key, which conflicts with one control. */
function settingCase(place: Place, file: string, key: string, control: Control): ConflictCase {
  return {
    place,
    file,
    content: JSON.stringify({
      [key]: {},
    }),
    controls: [control],
  };
}

/** Describe an entry whose presence conflicts with the listed controls. */
function entryCase(
  place: Place,
  file: string,
  controls: readonly Control[],
  content: string = "Synthetic content.",
): ConflictCase {
  return {
    place,
    file,
    content,
    controls,
  };
}

/** Cover each conflicting key, directory and file in one of the places. */
function conflictCases(): ConflictCase[] {
  return [
    settingCase("personal", ".config/opencode/opencode.json", "plugins", "plugins"),
    settingCase("personal", ".config/opencode/opencode.jsonc", "plugin", "plugins"),
    settingCase("personal", ".opencode/opencode.json", "mcp", "mcp"),
    settingCase("ancestor", "opencode.json", "warming", "warming"),
    settingCase("ancestor", "opencode.jsonc", "automations", "hooks"),
    settingCase("ancestor", ".opencode/opencode.json", "lsp", "hooks"),
    settingCase("worktree", "opencode.jsonc", "formatter", "hooks"),
    settingCase("worktree", "opencode.json", "commands", "hooks"),
    settingCase("worktree", "opencode.json", "agents", "agent"),
    settingCase("worktree", "opencode.jsonc", "default_agent", "agent"),
    settingCase("worktree", ".opencode/opencode.json", "model", "model"),
    settingCase("worktree", ".opencode/opencode.jsonc", "permissions", "tools"),
    settingCase("worktree", "opencode.json", "instructions", "instructions"),
    settingCase("worktree", "opencode.json", "skills", "skills"),
    entryCase("personal", ".config/opencode/plugin/synthetic.ts", ["plugins"]),
    entryCase("worktree", ".opencode/plugins/synthetic.ts", ["plugins"]),
    entryCase("personal", ".opencode/agent/synthetic.md", ["agent"]),
    entryCase("ancestor", ".opencode/agents/synthetic.md", ["agent"]),
    entryCase("personal", ".config/opencode/command/synthetic.md", ["hooks"]),
    entryCase("worktree", ".opencode/commands/synthetic.md", ["hooks"]),
    entryCase("ancestor", ".opencode/mode/synthetic.md", ["agent"]),
    entryCase("personal", ".opencode/modes/synthetic.md", ["agent"]),
    entryCase("personal", ".config/opencode/skill/synthetic/SKILL.md", ["skills"]),
    entryCase("worktree", ".opencode/skills/synthetic/SKILL.md", ["skills"]),
    entryCase("worktree", ".mcp.json", ["mcp"], "{}"),
    entryCase("personal", ".claude/settings.json", ["hooks"], '{ "hooks": { "Stop": [] } }'),
    entryCase("worktree", ".claude/skills/synthetic/SKILL.md", ["skills"]),
    entryCase("ancestor", "AGENTS.md", ["instructions"]),
    entryCase("worktree", "CLAUDE.md", ["instructions"]),
    entryCase("personal", ".claude/CLAUDE.md", ["instructions"]),
    entryCase("worktree", "opencode.json", ["hooks", "mcp", "plugins", "warming"], "{ broken"),
  ];
}

it.each(conflictCases())(
  "isolate $controls from $place $file",
  /** The place has no conflict before the entry exists. */
  function isolateConflict({ place, file, content, controls }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const before = activationEvidence(route, layout.first, pid);

    writeText(join(placeDirectory(layout, place), file), content);

    const after = activationEvidence(route, layout.first, pid);

    /** Describe the isolated setting of one control. */
    function isolatedControl(control: Control) {
      return isolated(control, place);
    }

    /** Describe every conflict that the entry causes. */
    function expectedConflicts() {
      return controls.map(isolatedControl);
    }

    expectEvidence(placeEvidence(before), []);

    expectEvidence(withoutDigests(placeEvidence(after)), expectedConflicts());
  },
);

it(
  "report no conflict for settings that set no judged control",
  /** A harmless file passes beside a conflicting one. */
  function ignoreHarmlessSettings() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    writeText(join(layout.first, "opencode.json"), '{ "$schema": "synthetic", "share": "manual" }');

    writeText(join(layout.first, ".claude", "settings.json"), '{ "theme": "dark" }');

    const harmless = activationEvidence(route, layout.first, pid);

    writeText(join(layout.first, ".claude", "settings.json"), '{ "hooks": { "Stop": [] } }');

    const conflicting = activationEvidence(route, layout.first, pid);

    expectEvidence(placeEvidence(harmless), []);

    expectEvidence(withoutDigests(placeEvidence(conflicting)), [isolated("hooks", "worktree")]);
  },
);

it(
  "name each control and document once, from the compiled settings to the worktree",
  /** Two keys of one control in one file give one item, and the places keep their order. */
  function orderPlaces() {
    const layout = createLayout();

    const personal = '{ "plugin": [], "plugins": [] }';

    const ancestor = '{ "automations": true, "lsp": true }';

    const worktree = '{ "mcp": {} }';

    writeText(join(layout.first, "opencode.json"), worktree);

    writeText(join(layout.parent, "opencode.json"), ancestor);

    writeText(join(layout.home, ".config", "opencode", "opencode.json"), personal);

    const evidence = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    expectEvidence(evidence, [
      ...compiledEvidence(JSON.stringify(cleanDocument)),
      isolated("plugins", "personal", personal),
      isolated("hooks", "ancestor", ancestor),
      isolated("mcp", "worktree", worktree),
    ]);
  },
);

/** Describe the finding that a decision reports for one item. */
function finding(stage: string, { control, verdict, source, rule }: ControlEvidence) {
  return {
    stage,
    control,
    verdict,
    source,
    rule,
  };
}

/** The decision has exactly these fields and findings. */
function expectDecision(observed: ReturnType<typeof decideRestriction>, expected: object) {
  expect(observed).toStrictEqual(expected);
}

it(
  "admit isolated settings at activation and block them on a shared service",
  /** The same worktree setting is harmless only when the service does not load it. */
  function decideActivation() {
    const layout = createLayout();

    const content = privateServerSettings();

    writeText(join(layout.first, "opencode.json"), content);

    const route = dedicatedRoute(layout);

    const { restriction } = route;

    const dedicated = activationEvidence(route, layout.first, pid);

    const shared = activationEvidence(approvedRoute(), layout.first, pid);

    const admitted = decideRestriction(restriction, dedicated, "activation");

    const blocked = decideRestriction(restriction, shared, "activation");

    /** Describe the finding of one item under the stage of the route. */
    function stageFinding(item: ControlEvidence) {
      return finding(restriction.stage, item);
    }

    /** List the blockers of the shared service in the order of the controls. */
    function expectedBlockers() {
      const items = [
        unprovableControl("plugins", "service"),
        unprovableControl("mcp", "service"),
        denied("mcp", "worktree", content),
        unprovableControl("hooks", "service"),
        unprovableControl("warming", "service"),
      ];

      return items.map(stageFinding);
    }

    expectDecision(admitted, {
      admitted: true,
      digest: restrictionDigest(restriction),
      gaps: [],
      isolated: [stageFinding(isolated("mcp", "worktree"))],
    });

    expectDecision(blocked, {
      admitted: false,
      blockers: expectedBlockers(),
    });
  },
);

/** The serialized result repeats no private text and no directory. */
function expectNoPrivateText(observed: unknown, secrets: readonly string[]) {
  const serialized = JSON.stringify(observed);

  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
}

it(
  "keep private settings and paths out of every result",
  /** Each result names a kind of place and a rule, never what it read. */
  function withholdPrivateText() {
    const content = privateServerSettings();

    const layout = createLayout(content);

    writeText(join(layout.first, "opencode.json"), content);

    writeText(join(layout.home, ".opencode", "opencode.json"), content);

    const route = dedicatedRoute(layout);

    const dedicated = activationEvidence(route, layout.first, pid);

    const shared = activationEvidence(approvedRoute(), layout.first, pid);

    const document = documentEvidence(route, JSON.parse(content));

    const decision = decideRestriction(route.restriction, dedicated, "activation");

    expectNoPrivateText(
      [dedicated, shared, document, decision],
      [privateText, "synthetic-token", layout.base],
    );
  },
);

/** The list has exactly these paths in this order. */
function expectPaths(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toStrictEqual(expected);
}

it.each<{
  /** Name the platform of the machine. */
  readonly platform: NodeJS.Platform;

  /** List the paths that OpenCode reads there. */
  readonly expected: readonly string[];
}>([
  {
    platform: "darwin",
    expected: [
      "/Library/Application Support/opencode",
      "/Library/Managed Preferences/synthetic/ai.opencode.managed.plist",
      "/Library/Managed Preferences/ai.opencode.managed.plist",
    ],
  },
  {
    platform: "linux",
    expected: ["/etc/opencode"],
  },
  {
    platform: "win32",
    expected: ["D:\\ProgramData\\opencode"],
  },
  {
    platform: "freebsd",
    expected: ["/etc/opencode"],
  },
])(
  "list the settings of a $platform machine",
  /** The Windows directory is on another drive than usual, so the drive shows. */
  function listSystemSettings({ platform, expected }) {
    const observed = systemSettings(platform, "synthetic", "D:\\Windows");

    expectPaths(observed, expected);
  },
);

/** Locate the settings of a machine below a temporary directory. */
type MachineSettings = {
  /** The settings directory of the machine. */
  readonly directory: string;

  /** The managed preferences of the user. */
  readonly userPreferences: string;

  /** The managed preferences of every user. */
  readonly sharedPreferences: string;
};

/** Name the settings of a machine below the temporary root, without creating them. */
function machineSettings({ base }: Layout): MachineSettings {
  return {
    directory: join(base, "system", "opencode"),
    userPreferences: join(base, "preferences", "synthetic", "ai.opencode.managed.plist"),
    sharedPreferences: join(base, "preferences", "ai.opencode.managed.plist"),
  };
}

/** List the paths of a machine with the directory first and the shared preferences last. */
function machinePaths({ directory, userPreferences, sharedPreferences }: MachineSettings) {
  return [directory, userPreferences, sharedPreferences];
}

/** Create the settings directory with a file that holds a private address. */
function createSystemDirectory({ directory }: MachineSettings) {
  writeText(join(directory, "opencode.jsonc"), privateServerSettings());
}

/** Create the settings directory without any file. */
function createEmptySystemDirectory({ directory }: MachineSettings) {
  mkdirSync(directory, {
    recursive: true,
  });
}

/** Create the managed preferences of the user with a private text. */
function createUserPreferences({ userPreferences }: MachineSettings) {
  writeText(userPreferences, privateText);
}

/** Create the managed preferences of every user with a private text. */
function createSharedPreferences({ sharedPreferences }: MachineSettings) {
  writeText(sharedPreferences, privateText);
}

/** Create two entries of the machine at once. */
function createDirectoryAndPreferences(machine: MachineSettings) {
  createSystemDirectory(machine);

  createSharedPreferences(machine);
}

it.each<{
  /** Name the existing entries in the title. */
  readonly entries: string;

  /** Create those entries. */
  readonly create: (machine: MachineSettings) => void;
}>([
  {
    entries: "a system directory",
    create: createSystemDirectory,
  },
  {
    entries: "an empty system directory",
    create: createEmptySystemDirectory,
  },
  {
    entries: "managed preferences of the user",
    create: createUserPreferences,
  },
  {
    entries: "shared managed preferences",
    create: createSharedPreferences,
  },
  {
    entries: "a system directory and managed preferences",
    create: createDirectoryAndPreferences,
  },
])(
  "block a restricted stage on a machine with $entries",
  /** The dedicated service passes before the machine has settings, which it cannot switch off. */
  function refuseSystemSettings({ create }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const { restriction } = route;

    const machine = machineSettings(layout);

    const paths = machinePaths(machine);

    const before = activationEvidence(route, layout.first, pid, paths);

    create(machine);

    const after = activationEvidence(route, layout.first, pid, paths);

    const decision = decideRestriction(restriction, after, "activation");

    /** Describe the finding of one item under the stage of the route. */
    function stageFinding(item: ControlEvidence) {
      return finding(restriction.stage, item);
    }

    /** List the blockers that the settings of the machine cause. */
    function expectedBlockers() {
      return unprovable("system").map(stageFinding);
    }

    expectEvidence(before, compiledEvidence(JSON.stringify(cleanDocument)));

    expectEvidence(after, [
      ...compiledEvidence(JSON.stringify(cleanDocument)),
      ...unprovable("system"),
    ]);

    expectDecision(decision, {
      admitted: false,
      blockers: expectedBlockers(),
    });

    expectNoPrivateText([after, decision], [privateText, "synthetic-token", layout.base]);
  },
);

it(
  "report system settings before the places of the checkout",
  /** A service that Tessera did not start reads the settings of the machine too. */
  function orderSystemSettings() {
    const layout = createLayout();

    const content = privateServerSettings();

    const machine = machineSettings(layout);

    createSystemDirectory(machine);

    writeText(join(layout.first, "opencode.json"), content);

    const paths = machinePaths(machine);

    const shared = activationEvidence(approvedRoute(), layout.first, pid, paths);

    const dedicated = activationEvidence(dedicatedRoute(layout), layout.first, pid, paths);

    writeDatabase(layout.data, "INSERT INTO account VALUES ('synthetic-account')");

    const published = activationEvidence(dedicatedRoute(layout), layout.first, pid, paths);

    const foreign = activationEvidence(dedicatedRoute(layout), layout.first, pid + 1, paths);

    /** List what a service that Tessera did not start reports. */
    function expectedShared() {
      return [
        ...unprovable("service"),
        ...unprovable("system"),
        denied("mcp", "worktree", content),
      ];
    }

    expectEvidence(shared, expectedShared());

    expectEvidence(dedicated, [
      ...compiledEvidence(JSON.stringify(cleanDocument)),
      ...unprovable("system"),
      isolated("mcp", "worktree", content),
    ]);

    expectEvidence(published, [
      ...compiledEvidence(JSON.stringify(cleanDocument)),
      ...unprovable("account"),
      ...unprovable("system"),
      isolated("mcp", "worktree", content),
    ]);

    expectEvidence(foreign, [
      ...unprovable("service").map(mandatory),
      ...unprovable("system"),
      denied("mcp", "worktree", content),
    ]);
  },
);

/** Report that the data directory does not record this start, which no option excuses. */
function otherStart(control: Control): ControlEvidence {
  return mandatory({
    control,
    verdict: "deny",
    source: "service",
    rule: "Differs",
  });
}

/** Each startup control fails, and only because the record names another start. */
function expectOtherStart(observed: readonly ControlEvidence[]) {
  expectEvidence(observed.filter(isFailure), startupControls.map(otherStart));
}

it.each<{
  /** Describe the record in the title. */
  readonly record: string;

  /** Damage the record of the layout. */
  readonly damage: (layout: Layout) => void;
}>([
  {
    record: "no record",
    /** Remove the record. */
    damage: function removeRecord(layout) {
      rmSync(recordPath(layout));
    },
  },
  {
    record: "another process",
    /** Record a process that does not answer. */
    damage: function recordOtherProcess(layout) {
      writeRecord(layout.data, {
        ...exactRecord(layout),
        pid: pid + 1,
      });
    },
  },
  {
    record: "other settings",
    /** Record a process that read another directory. */
    damage: function recordOtherSettings(layout) {
      writeRecord(layout.data, {
        ...exactRecord(layout),
        settings: join(layout.base, "other-settings"),
      });
    },
  },
  {
    record: "another home",
    /** Record a process that lived in another directory. */
    damage: function recordOtherHome(layout) {
      writeRecord(layout.data, {
        ...exactRecord(layout),
        home: join(layout.base, "other-home"),
      });
    },
  },
  {
    record: "another checkout",
    /** E-13:AC-04: record a process that was started for the second checkout. */
    damage: function recordOtherCheckout(layout) {
      writeRecord(layout.data, {
        ...exactRecord(layout),
        checkout: layout.second,
      });
    },
  },
  {
    record: "another settings digest",
    /** Record a process during whose start other compiled bytes stood there. */
    damage: function recordOtherBytes(layout) {
      writeRecord(layout.data, {
        ...exactRecord(layout),
        settingsDigest: sha256("Other compiled settings."),
      });
    },
  },
  {
    record: "other variable names",
    /** Record a process that got a variable which the route does not name. */
    damage: function recordOtherNames(layout) {
      writeRecord(layout.data, {
        ...exactRecord(layout),
        variables: ["PROBE_KEY"],
      });
    },
  },
  {
    record: "a text that is no JSON",
    /** Leave the object open. */
    damage: function truncateRecord(layout) {
      writeText(recordPath(layout), '{ "pid": ');
    },
  },
  {
    record: "a linked record",
    /** Move the exact record away and leave a link to it. */
    damage: function linkRecord(layout) {
      linkFileOutside(layout, recordPath(layout));
    },
  },
])(
  "refuse a data directory with $record",
  /** The exact record passes first. */
  function refuseOtherRecord({ damage }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const before = activationEvidence(route, layout.first, pid);

    damage(layout);

    const after = activationEvidence(route, layout.first, pid);

    expectEvidence(before, compiledEvidence(JSON.stringify(cleanDocument)));

    expectOtherStart(after);
  },
);

it(
  "match the recorded variable names with those of the route in any order",
  /** The record sorts the names, while the route keeps the order of its author. */
  function matchVariableNames() {
    const layout = createLayout();

    writeRecord(layout.data, {
      ...exactRecord(layout),
      variables: ["OTHER_KEY", "PROBE_KEY"],
    });

    const route: RestrictedRoute = {
      ...dedicatedRoute(layout),
      variables: ["PROBE_KEY", "OTHER_KEY"],
    };

    const named = activationEvidence(route, layout.first, pid);

    const unnamed = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    expectEvidence(named, compiledEvidence(JSON.stringify(cleanDocument)));

    expectOtherStart(unnamed);
  },
);

it(
  "refuse the service of the first checkout for the second one",
  /**
   * E-13:AC-04: the record names the checkout of its start, so a link that leads there passes and
   * another checkout does not.
   */
  function refuseForeignCheckout() {
    const layout = createLayout();

    const link = join(layout.parent, "first-link");

    symlinkSync(layout.first, link, "junction");

    const route = dedicatedRoute(layout);

    const started = activationEvidence(route, layout.first, pid);

    const linked = activationEvidence(route, link, pid);

    const other = activationEvidence(route, layout.second, pid);

    expectEvidence(started, compiledEvidence(JSON.stringify(cleanDocument)));

    expectEvidence(linked, compiledEvidence(JSON.stringify(cleanDocument)));

    expectOtherStart(other);
  },
);

/** The record refuses each startup control, whatever the other sources report. */
function expectRefusingRecord(observed: readonly ControlEvidence[]) {
  expectEvidence(observed.filter(isFromService), startupControls.map(otherStart));
}

it(
  "refuse the service of a checkout that no longer exists",
  /** E-13:AC-04: a path without a real place proves nothing, although the record spells it too. */
  function refuseRemovedCheckout() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const present = activationEvidence(route, layout.first, pid);

    rmSync(layout.first, {
      recursive: true,
    });

    const removed = activationEvidence(route, layout.first, pid);

    expectEvidence(present, compiledEvidence(JSON.stringify(cleanDocument)));

    expectRefusingRecord(removed);
  },
);

/** The record has the name that earlier starts gave it. */
function expectRecordName(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "keep the name of the start record",
  /** A data directory of an earlier start stays readable. */
  function keepRecordName() {
    expectRecordName(startRecordName, "tessera-service.json");
  },
);

it(
  "refuse a copy of a data directory together with its record",
  /** The record names the directory of its start, so the original alone passes. */
  function refuseCopiedData() {
    const layout = createLayout();

    const copy = join(layout.base, "copied-data");

    cpSync(layout.data, copy, {
      recursive: true,
    });

    const copied = {
      ...layout,
      data: copy,
    };

    const original = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    const refused = activationEvidence(dedicatedRoute(copied), layout.first, pid);

    expectEvidence(original, compiledEvidence(JSON.stringify(cleanDocument)));

    expectOtherStart(refused);
  },
);

it.each<{
  /** Name the damage of the approved bytes in the title. */
  readonly damage: string;

  /** Take the approved bytes away from the compiled file. */
  readonly apply: (path: string) => void;

  /** Name the rule that each startup control then breaks. */
  readonly rule: "Differs" | "Unprovable";
}>([
  {
    damage: "one added byte",
    /** Add a line break, which leaves the decoded value as it was. */
    apply: function addLineBreak(path) {
      writeText(path, `${JSON.stringify(cleanDocument)}\n`);
    },
    rule: "Differs",
  },
  {
    damage: "one byte that breaks the JSON",
    /** Replace the closing brace with a space. */
    apply: function breakObject(path) {
      writeFileSync(path, JSON.stringify(cleanDocument).replace(/\}$/u, " "));
    },
    rule: "Unprovable",
  },
  {
    damage: "a removed file",
    apply: rmSync,
    rule: "Unprovable",
  },
])(
  "refuse $damage with every startup control optional",
  /**
   * The unchanged file passes with the same optional controls. Without the approved bytes, an
   * unprovable control is as unapproved as a differing one.
   */
  function refuseDamagedBytes({ apply, rule }) {
    const layout = createLayout();

    const route = excusing(dedicatedRoute(layout), ...startupControls);

    const { restriction } = route;

    const unchanged = activationEvidence(route, layout.first, pid);

    apply(compiledPath(layout));

    const damaged = activationEvidence(route, layout.first, pid);

    const admitted = decideRestriction(restriction, unchanged, "activation");

    const blocked = decideRestriction(restriction, damaged, "activation");

    /** Describe the finding of one control, which does not repeat the mandatory key. */
    function stageFinding(control: Control) {
      return finding(restriction.stage, problem(control, rule));
    }

    expectDecision(admitted, {
      admitted: true,
      digest: restrictionDigest(restriction),
      gaps: [],
      isolated: [],
    });

    expectDecision(blocked, {
      admitted: false,
      blockers: startupControls.map(stageFinding),
    });
  },
);

it(
  "leave a broken rule of approved bytes to the optional controls",
  /** The route approves these exact bytes, so the option of its stage can excuse the rule. */
  function excuseApprovedRule() {
    const text = JSON.stringify({
      ...cleanDocument,
      warming: true,
    });

    const layout = createLayout(text);

    const route = excusing(dedicatedRoute(layout), ...startupControls);

    const { restriction } = route;

    const evidence = activationEvidence(route, layout.first, pid);

    const decision = decideRestriction(restriction, evidence, "activation");

    expectEvidence(evidence, compiledEvidence(text, problem("warming", "Unapproved")));

    expectDecision(decision, {
      admitted: true,
      digest: restrictionDigest(restriction),
      gaps: [finding(restriction.stage, problem("warming", "Unapproved"))],
      isolated: [],
    });
  },
);

/** Remove the Git entry of a checkout. */
function removeGitEntry(checkout: string) {
  rmSync(join(checkout, ".git"), {
    recursive: true,
  });
}

/** Report that the checkout is not the root of its own repository, which no option excuses. */
function noRepository(control: Control): ControlEvidence {
  return mandatory(unprovableControl(control, "worktree"));
}

/** Each startup control fails, and only because the checkout is no repository. */
function expectNoRepository(observed: readonly ControlEvidence[]) {
  expectEvidence(observed.filter(isFailure), startupControls.map(noRepository));
}

/** No item of the evidence denies or leaves open its control. */
function expectNoFailure(observed: readonly ControlEvidence[]) {
  expectEvidence(observed.filter(isFailure), []);
}

it(
  "refuse another process of a named service with every startup control optional",
  /** A route without a service keeps its items unmarked, so its options still excuse them. */
  function refuseOtherProcess() {
    const layout = createLayout();

    const named = excusing(dedicatedRoute(layout), ...startupControls);

    const unnamed = excusing(approvedRoute(), ...startupControls);

    const answered = activationEvidence(named, layout.first, pid);

    const other = activationEvidence(named, layout.first, pid + 1);

    const shared = activationEvidence(unnamed, layout.first, pid + 1);

    const admitted = decideRestriction(named.restriction, answered, "activation");

    const blocked = decideRestriction(named.restriction, other, "activation");

    /** Describe the finding of one unproven control, which does not repeat the mandatory key. */
    function stageFinding(item: ControlEvidence) {
      return finding(named.restriction.stage, item);
    }

    expectEvidence(other, unprovable("service").map(mandatory));

    expectEvidence(shared, unprovable("service"));

    expectDecision(admitted, {
      admitted: true,
      digest: restrictionDigest(named.restriction),
      gaps: [],
      isolated: [],
    });

    expectDecision(blocked, {
      admitted: false,
      blockers: unprovable("service").map(stageFinding),
    });
  },
);

it(
  "refuse a missing repository without a service, with startup controls optional",
  /** The options excuse the unknown service, but never the missing repository. */
  function refuseUnnamedWithoutRepository() {
    const layout = createLayout();

    const route = excusing(approvedRoute(), ...startupControls);

    const { restriction } = route;

    const present = activationEvidence(route, layout.first, pid);

    removeGitEntry(layout.first);

    const missing = activationEvidence(route, layout.first, pid);

    const admitted = decideRestriction(restriction, present, "activation");

    const blocked = decideRestriction(restriction, missing, "activation");

    /** Describe the excused finding of one control of the unknown service. */
    function serviceFinding(control: Control) {
      return finding(restriction.stage, unprovableControl(control, "service"));
    }

    /** Describe the finding of one control that the missing repository blocks. */
    function repositoryFinding(control: Control) {
      return finding(restriction.stage, unprovableControl(control, "worktree"));
    }

    expectEvidence(present, unprovable("service"));

    expectEvidence(missing, [...unprovable("service"), ...startupControls.map(noRepository)]);

    expectDecision(admitted, {
      admitted: true,
      digest: restrictionDigest(restriction),
      gaps: startupControls.map(serviceFinding),
      isolated: [],
    });

    expectDecision(blocked, {
      admitted: false,
      blockers: startupControls.map(repositoryFinding),
    });
  },
);

it.each<{
  /** Describe the refused Git directory in the title. */
  readonly content: string;

  /** Put the entry into a checkout that has none. */
  readonly create: (path: string) => void;
}>([
  {
    content: "no entry",
    /** Leave the directory empty. */
    create: function createEmptyDirectory(path) {
      mkdirSync(path);
    },
  },
  {
    content: "only HEAD",
    /** Write the file without the two directories. */
    create: function createLoneHead(path) {
      writeText(join(path, "HEAD"), branchHead);
    },
  },
  {
    content: "a HEAD with other text",
    /** Name neither a ref nor a commit. */
    create: function createOtherHead(path) {
      createRepository(path, "synthetic text\n");
    },
  },
  {
    content: "no HEAD",
    /** Keep the two directories without the file. */
    create: function createWithoutHead(path) {
      createRepository(path);

      rmSync(join(path, "HEAD"));
    },
  },
  {
    content: "no refs",
    /** Keep HEAD and the object directory alone. */
    create: function createWithoutRefs(path) {
      createRepository(path);

      rmSync(join(path, "refs"), {
        recursive: true,
      });
    },
  },
  {
    content: "no objects",
    /** Keep HEAD and the ref directory alone. */
    create: function createWithoutObjects(path) {
      createRepository(path);

      rmSync(join(path, "objects"), {
        recursive: true,
      });
    },
  },
])(
  "refuse a checkout whose .git directory has $content",
  /** The same checkout passes with a whole repository. */
  function refuseIncompleteRepository({ create }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const before = activationEvidence(route, layout.first, pid);

    removeGitEntry(layout.first);

    create(join(layout.first, ".git"));

    const after = activationEvidence(route, layout.first, pid);

    expectNoFailure(before);

    expectNoRepository(after);
  },
);

it.each<{
  /** Describe the accepted Git entry in the title. */
  readonly entry: string;

  /** Put the entry into a checkout that has none. */
  readonly create: (checkout: string) => void;
}>([
  {
    entry: "directory",
    /** Stand for the repository of the main checkout. */
    create: function createGitDirectory(checkout) {
      createRepository(join(checkout, ".git"));
    },
  },
  {
    entry: "directory at a commit",
    /** Name a commit by its ID, as a detached `HEAD` does. */
    create: function createDetachedDirectory(checkout) {
      createRepository(join(checkout, ".git"), `${"a".repeat(40)}\n`);
    },
  },
  {
    entry: "directory at a long commit ID",
    /** Name a commit by the longer ID of a SHA-256 repository. */
    create: function createLongDirectory(checkout) {
      createRepository(join(checkout, ".git"), `${"b".repeat(64)}\n`);
    },
  },
  {
    entry: "link to a directory",
    /** Keep the repository outside of the checkout and link to it. */
    create: function createLinkedDirectory(checkout) {
      const target = `${checkout}-repository`;

      createRepository(target);

      symlinkSync(target, join(checkout, ".git"), "junction");
    },
  },
  {
    entry: "file",
    /** Stand for a linked worktree, which names its repository in a file. */
    create: function createGitFile(checkout) {
      writeText(join(checkout, ".git"), "gitdir: ../first/.git/worktrees/second\n");
    },
  },
])(
  "accept a .git $entry and refuse a checkout without one",
  /** A service would read a directory above such a checkout as part of its project. */
  function requireGitEntry({ create }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    removeGitEntry(layout.first);

    const missing = activationEvidence(route, layout.first, pid);

    create(layout.first);

    const present = activationEvidence(route, layout.first, pid);

    expectNoRepository(missing);

    expectNoFailure(present);
  },
);

it.each<{
  /** Name the setting. */
  readonly key: "providers" | "compaction";

  /** Name the control of the setting. */
  readonly control: Control;
}>([
  {
    key: "providers",
    control: "model",
  },
  {
    key: "compaction",
    control: "compaction",
  },
])(
  "name a file with only $key as a conflict with its place",
  /** A file that only names its schema gives no conflict. */
  function nameOwnSetting({ key, control }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const path = join(layout.first, "opencode.json");

    writeText(path, '{ "$schema": "synthetic" }');

    const harmless = activationEvidence(route, layout.first, pid);

    writeText(
      path,
      JSON.stringify({
        [key]: {},
      }),
    );

    const conflicting = activationEvidence(route, layout.first, pid);

    expectEvidence(placeEvidence(harmless), []);

    expectEvidence(withoutDigests(placeEvidence(conflicting)), [isolated(control, "worktree")]);
  },
);

/** Remove the whole data directory. */
function removeDataDirectory(data: string) {
  rmSync(data, {
    recursive: true,
  });
}

/** Remove the database and keep its directory. */
function removeDatabase(data: string) {
  rmSync(databasePath(data));
}

/** Put a private text in place of the database, longer than the header of SQLite. */
function overwriteDatabase(data: string) {
  writeFileSync(databasePath(data), privateText.repeat(10));
}

/** Locate the file of old logins below a data directory. */
function oldLoginsPath(data: string) {
  return join(data, "opencode", "auth.json");
}

/** Put a file of old logins with a private text beside the database. */
function writeOldLogins(data: string) {
  writeFileSync(oldLoginsPath(data), privateText);
}

/** Put an empty file of old logins beside the database. */
function writeEmptyOldLogins(data: string) {
  writeFileSync(oldLoginsPath(data), "");
}

/** Change the data directory with SQL statements or with a change of its files. */
type DataChange =
  /** Statements that run on the database. */
  | string
  /** A change of the files below the data directory. */
  | ((data: string) => void);

/** Apply one change to a data directory. */
function changeData(data: string, change: DataChange) {
  if (typeof change === "string") {
    writeDatabase(data, change);

    return;
  }

  change(data);
}

/** List every file below a data directory, or nothing if the directory is missing. */
function dataFiles(data: string) {
  return existsSync(data) ? snapshot(data) : [];
}

/** The address of an account that no result may repeat. */
const privateEmail = "synthetic-account@example.invalid";

/** The item comes from the record of the start. */
function isFromService({ source }: ControlEvidence) {
  return source === "service";
}

/** The item comes from anywhere else. */
function isNotFromService(item: ControlEvidence) {
  return !isFromService(item);
}

/** Drop what the record of the start says. */
function dropRecordItems(evidence: readonly ControlEvidence[]) {
  return evidence.filter(isNotFromService);
}

it.each<{
  /** Describe the data directory in the title. */
  readonly state: string;

  /** Supply the change of the clean data directory. */
  readonly change: DataChange;

  /** List what the change takes from the record of the start. It is absent when nothing. */
  readonly lost?: readonly ControlEvidence[];
}>([
  {
    state: "a missing data directory",
    change: removeDataDirectory,
    // Removing the whole directory also removes the record of the start.
    lost: startupControls.map(otherStart),
  },
  {
    state: "a missing database",
    change: removeDatabase,
  },
  {
    state: "a file that is no database",
    change: overwriteDatabase,
  },
  {
    state: "a file of old logins",
    change: writeOldLogins,
  },
  {
    state: "an empty file of old logins",
    change: writeEmptyOldLogins,
  },
  {
    state: "no kv table",
    change: "DROP TABLE kv",
  },
  {
    state: "no credential table",
    change: "DROP TABLE credential",
  },
  {
    state: "no account table",
    change: "DROP TABLE account",
  },
  {
    state: "no account_state table",
    change: "DROP TABLE account_state",
  },
  {
    state: "no control_account table",
    change: "DROP TABLE control_account",
  },
  {
    state: "settings of an organization",
    change: `INSERT INTO kv VALUES ('wellknown:${privateText}', '${privateText}')`,
  },
  {
    state: "a login to the console",
    change: `INSERT INTO credential VALUES ('${privateText}', 'opencode')`,
  },
  {
    state: "an account",
    change: `INSERT INTO account VALUES ('${privateText}')`,
  },
  {
    state: "an account state",
    change: `INSERT INTO account_state VALUES (1, '${privateText}')`,
  },
  {
    state: "a control account",
    change: `INSERT INTO control_account VALUES ('${privateEmail}')`,
  },
  {
    state: "several settings of accounts",
    change: `
      INSERT INTO kv VALUES ('wellknown:synthetic', '${privateText}');
      INSERT INTO account VALUES ('synthetic-account');
    `,
  },
])(
  "block a restricted stage on a data directory with $state",
  /** The clean data directory passes first. The check reads it and writes nothing. */
  function refuseAccountSettings({ change, lost = [] }) {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    const { restriction } = route;

    const before = activationEvidence(route, layout.first, pid);

    changeData(layout.data, change);

    const files = dataFiles(layout.data);

    const after = activationEvidence(route, layout.first, pid);

    const decision = decideRestriction(restriction, after, "activation");

    /** Describe the finding of one item under the stage of the route. */
    function stageFinding(item: ControlEvidence) {
      return finding(restriction.stage, item);
    }

    /** List the blockers that the settings of an account cause. */
    function expectedBlockers() {
      return unprovable("account").map(stageFinding);
    }

    // One row also loses the start record, and only the blockers of the account are judged.
    const withoutRecord = dropRecordItems(after);

    expectEvidence(before, compiledEvidence(JSON.stringify(cleanDocument)));

    expectEvidence(withoutRecord, [
      ...compiledEvidence(JSON.stringify(cleanDocument)),
      ...unprovable("account"),
    ]);

    expectEvidence(after.filter(isFromService), lost);

    const judged = decideRestriction(restriction, withoutRecord, "activation");

    expectDecision(judged, {
      admitted: false,
      blockers: expectedBlockers(),
    });

    expectNoPrivateText(
      [after, decision],
      [privateText, "synthetic-token", privateEmail, "wellknown:", layout.base],
    );

    expectSameFiles(dataFiles(layout.data), files);
  },
);

it.each<{
  /** Describe the content of the database in the title. */
  readonly content: string;

  /** Supply the statements that add it. */
  readonly statements: string;
}>([
  {
    content: "other keys",
    statements: `
      INSERT INTO kv VALUES ('theme', 'dark');
      INSERT INTO kv VALUES ('cache:wellknown:synthetic', 'synthetic');
    `,
  },
  {
    content: "other credentials",
    statements: `
      INSERT INTO credential VALUES ('first', 'synthetic-provider');
      INSERT INTO credential VALUES ('second', NULL);
      INSERT INTO credential VALUES ('opencode', 'opencode-synthetic');
    `,
  },
])(
  "allow a restricted stage on a database with $content",
  /** Only the settings of an account count. */
  function allowHarmlessData({ statements }) {
    const layout = createLayout();

    writeDatabase(layout.data, statements);

    const evidence = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    expectEvidence(evidence, compiledEvidence(JSON.stringify(cleanDocument)));
  },
);

it(
  "prove no startup control from a data directory that is named by a relative path",
  /** A clean database lies there, but the service can resolve the path from elsewhere. */
  function refuseRelativeData() {
    const layout = createLayout();

    const data = relative(process.cwd(), layout.data);

    const renamed = {
      ...layout,
      data,
    };

    const absolute = activationEvidence(dedicatedRoute(layout), layout.first, pid);

    // The record names the same relative path, so that only the path itself is at fault.
    writeRecord(layout.data, exactRecord(renamed));

    const refused = activationEvidence(dedicatedRoute(renamed), layout.first, pid);

    const text = JSON.stringify(cleanDocument);

    expectEvidence(absolute, compiledEvidence(text));

    expectEvidence(refused, [...compiledEvidence(text), ...unprovable("account")]);

    expectNoPrivateText(refused, [layout.base, data]);
  },
);

/** Run one check while a connection with a write-ahead log holds the database open. */
function withLoggingWriter(data: string, check: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(databasePath(data));

  try {
    database.exec("PRAGMA journal_mode = WAL");

    // Without a checkpoint, a new row stays in the log while the connection is open.
    database.exec("PRAGMA wal_autocheckpoint = 0");

    // The first write creates the log, which a read-only connection needs.
    database.exec("INSERT INTO kv VALUES ('theme', 'dark')");

    check(database);
  } finally {
    database.close();
  }
}

it(
  "count an account that only the write-ahead log holds",
  /** The same open connection passes before the row exists. */
  function readWriteAheadLog() {
    const layout = createLayout();

    const route = dedicatedRoute(layout);

    /** Judge the open database before and after the row of an account. */
    function judgeLoggedRow(database: DatabaseSync) {
      const before = activationEvidence(route, layout.first, pid);

      const stored = sha256(readFileSync(databasePath(layout.data)));

      database.exec(`INSERT INTO account VALUES ('${privateText}')`);

      const after = activationEvidence(route, layout.first, pid);

      const text = JSON.stringify(cleanDocument);

      // An unchanged database file shows that only the log holds the row.
      expectSameDigest(sha256(readFileSync(databasePath(layout.data))), stored);

      expectEvidence(before, compiledEvidence(text));

      expectEvidence(after, [...compiledEvidence(text), ...unprovable("account")]);

      expectNoPrivateText(after, [privateText, "synthetic-token", layout.base]);
    }

    withLoggingWriter(layout.data, judgeLoggedRow);
  },
);
