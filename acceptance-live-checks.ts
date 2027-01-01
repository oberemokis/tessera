import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Config, ConfigProvider, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { inherit, readCheckout } from "./acceptance-environment.ts";
import { CheckoutChanged } from "./acceptance-live-record.ts";
import { refuse } from "./acceptance-live-site.ts";
import { temporary } from "./api/orca-fixture.ts";
import { text } from "./evaluation/acceptance.ts";
import { hasTrustedLaunch, launchArguments } from "./launch.ts";

const root = realpathSync(import.meta.dirname);

/** Name the port of the development database, which no acceptance may use. */
const DEVELOPMENT_PORT = 55432;

const databaseVariables = ["POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD", "POSTGRES_PORT"];

const usage = `Usage: bun --env-file=<database settings> acceptance-live.ts
  --run <new directory>        receives the project, the kept items, the requests, the answers
                               and the record
  --home <OpenCode home>       prepared directory with the login and an empty config/opencode
  --model <provider/model>     model of every session
  --limit <2 to 9999>          stop once a look finds this many model requests. The program looks
                               every 2 seconds, and up to 83 seconds later if OpenCode does not
                               answer, so a run can end above this number
  --account <name>             name for the person who gives the three answers, shown only on
                               the terminal
  --dry                        stop before the first session`;

const named = {
  type: "string",
} as const;

const options = {
  /** Name the directory that the program creates for this run. */
  run: named,

  /** Name the prepared home of OpenCode. */
  home: named,

  /** Name the model of every session with its provider. */
  model: named,

  /** Limit the model requests of the whole run. */
  limit: named,

  /** Name the person who decides, for the terminal. */
  account: named,

  /** Stop before the first session. */
  dry: {
    type: "boolean",
    default: false,
  },
} as const;

const decodeArguments = S.decodeUnknownEffect(
  S.Struct({
    /** Name the directory that the program creates. */
    run: text,

    /** Name the prepared home of OpenCode. */
    home: text,

    /** Name provider and model. Only the first slash separates them. */
    model: S.String.check(S.isPattern(/^[^/\s]+\/\S+$/u)),

    /** Limit the model requests. Half of the limit must be at least one request. */
    limit: S.String.check(S.isPattern(/^(?:[2-9]|[1-9]\d{1,3})$/u)),

    /** Name the person. */
    account: S.String.check(S.isPattern(/^[\w.@-]+$/u)),

    /** Stop before the first session. */
    dry: S.Boolean,
  }),
  {
    onExcessProperty: "error",
  },
);

/** Print the usage instead of the error of a decoder, which would repeat an argument. */
function refuseArguments() {
  return refuse(usage);
}

/** Decode the arguments. Anything unknown, missing or malformed prints the usage. */
export const readArguments = Effect.fn(function* (args: string[]) {
  /** Separate the options. An unknown one throws. */
  function parse() {
    return parseArgs({
      args,
      options,
    }).values;
  }

  const values = yield* Effect.try({
    try: parse,
    catch: refuseArguments,
  });

  const { model, limit, ...others } = yield* Effect.mapError(
    decodeArguments(values),
    refuseArguments,
  );

  const separator = model.indexOf("/");

  return {
    ...others,
    limit: Number(limit),
    model: {
      providerID: model.slice(0, separator),
      id: model.slice(separator + 1),
    },
  };
});

/** Refuse a start with another Bun or from another directory. */
export const requireLaunch = Effect.fn(function* () {
  if (!hasTrustedLaunch()) {
    return yield* refuse("Start the pinned Bun from the root of this repository");
  }
});

/** Read the commit and the changes of this repository. */
function readRepository() {
  return readCheckout(root);
}

/** Report a checkout that Git cannot read. */
function refuseCheckout() {
  return refuse("Git cannot read this repository");
}

/** Find the commit of this checkout. With changes the record would name code that did not run. */
export const requireRevision = Effect.fn(function* () {
  const { revision, changes } = yield* Effect.try({
    try: readRepository,
    catch: refuseCheckout,
  });

  if (changes !== "") {
    return yield* refuse("The checkout has changes. Commit or remove them first");
  }

  return revision;
});

/** Report every later problem of the checkout in the same way. */
function reportChange() {
  return new CheckoutChanged();
}

/** Require the same clean commit again. An unreadable checkout counts as changed. */
export const requireSameRevision = Effect.fn(function* (revision: string) {
  const present = yield* Effect.mapError(requireRevision(), reportChange);

  if (present !== revision) {
    return yield* reportChange();
  }
});

/** Recognize the absolute path of an existing file. */
function isInstalled(binary: string) {
  return isAbsolute(binary) && existsSync(binary);
}

/** Find Orca, which the fixture starts from the same variable. */
export const requireOrca = Effect.fn(function* () {
  const binary = process.env.TESSERA_TEST_ORCA ?? "";

  if (!isInstalled(binary)) {
    return yield* refuse("TESSERA_TEST_ORCA must be the absolute path of Orca");
  }

  return binary;
});

/** Refuse a run directory whose parent does not exist. */
function refuseParent() {
  return refuse("The parent of the run directory does not exist");
}

/** Locate the directory of the run by its real path, because OpenCode reports real paths. */
export const locateRun = Effect.fn(function* (path: string) {
  const wanted = resolve(path);

  /** Find the real path of the directory around it. A missing one throws. */
  function findParent() {
    return realpathSync(dirname(wanted));
  }

  const parent = yield* Effect.try({
    try: findParent,
    catch: refuseParent,
  });

  const directory = join(parent, basename(wanted));

  if (existsSync(directory)) {
    return yield* refuse("The run directory already exists");
  }

  if (!relative(root, directory).startsWith("..")) {
    return yield* refuse("The run directory must be outside of this repository");
  }

  return directory;
});

/** Let the installer check the schema as the guide does. A failure throws. */
function checkSchema() {
  const script = join(root, "api", "install.ts");

  execFileSync(process.execPath, ["--no-env-file", ...launchArguments, script, "check"], {
    cwd: root,
    env: inherit(["PATH", "HOME", ...databaseVariables]),
    stdio: "ignore",
    timeout: 30000,
  });
}

/** Refuse settings that are missing or malformed, without repeating any of them. */
function refuseSettings() {
  return refuse("The database settings are missing or incomplete");
}

/** Refuse a database that the installer has not prepared. */
function refuseSchema() {
  return refuse("The database schema is not ready. Follow api/README.md");
}

/** Read the settings of a ready database and keep them from every later child process. */
export const takeDatabase = Effect.fn(function* () {
  const settings = yield* Config.all({
    username: Config.String("POSTGRES_USER"),
    database: Config.String("POSTGRES_DB"),
    password: Config.Redacted("POSTGRES_PASSWORD"),
    port: Config.Port("POSTGRES_PORT"),
  })
    .parse(ConfigProvider.fromEnvRecord(process.env))
    .pipe(Effect.mapError(refuseSettings));

  if (settings.port === DEVELOPMENT_PORT) {
    return yield* refuse(`Port ${DEVELOPMENT_PORT} belongs to the development database`);
  }

  yield* Effect.try({
    try: checkSchema,
    catch: refuseSchema,
  });

  // OpenCode, Orca and the check script run as children, and none of them needs the database.
  for (const name of databaseVariables) {
    Reflect.deleteProperty(process.env, name);
  }

  return settings;
});

/** Refuse a database with earlier work and return the version of its server. */
export const requireUnused = Effect.fn(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [found] = yield* sql`
    select exists (select 1 from tessera_runs) or exists (select 1 from tessera_journal) as used,
      current_setting('server_version') as version`;

  if (found?.used !== false) {
    return yield* refuse("The database already has runs. Prepare a new one");
  }

  return String(found.version);
});

/** Say where a program runs and what it can see. */
type Surroundings = {
  /** Name its directory. */
  readonly cwd: string;

  /** Supply its whole environment. */
  readonly env: Record<string, string>;
};

/** Ask a program for its version, and take three numbers with dots and a suffix such as `-rc.1`. */
function readVersion(program: string, { cwd, env }: Surroundings) {
  try {
    const output = execFileSync(program, ["--version"], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 8000,
    });

    return /\d+\.\d+\.\d+[\w.+-]*/u.exec(output)?.[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Read the version of a program.
 * @param program Name of an executable on the `PATH` that understands `--version`.
 * @returns The first version in its output with its suffix, or `null` if the program does not tell.
 */
export function versionOf(program: string) {
  return readVersion(program, {
    cwd: root,
    env: inherit(["PATH", "HOME"]),
  });
}

/** Ask Orca for its version in an empty profile, or return null if it does not tell. */
export const readOrcaVersion = Effect.fn(function* (binary: string) {
  const { directory } = yield* temporary;

  return readVersion(binary, {
    cwd: directory,
    env: {
      ...inherit(["PATH"]),
      HOME: directory,
      ORCA_USER_DATA_PATH: join(directory, "profile"),
    },
  });
}, Effect.scoped);
