import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Cause, Effect, Exit, Scope } from "effect";
import { connectSite } from "./acceptance-fixture.ts";
import {
  locateRun,
  readArguments,
  readOrcaVersion,
  requireLaunch,
  requireOrca,
  requireRevision,
  requireSameRevision,
  requireUnused,
  takeDatabase,
  versionOf,
} from "./acceptance-live-checks.ts";
import { requestMeter, turnLimit } from "./acceptance-live-meter.ts";
import { tell, writePrivately } from "./acceptance-live-output.ts";
import { askPerson, personalSteps } from "./acceptance-live-person.ts";
import {
  buildRecord,
  describeEnd,
  describeRoute,
  DIRECTION,
  emptyProgress,
  type End,
  type EndReport,
  keepInFile,
  type Progress as RecordedProgress,
  refusalOf,
  reportRoute,
  type RouteReport,
  type RunFacts,
  tagOf,
} from "./acceptance-live-record.ts";
import {
  awaitModel,
  findHome,
  formatModel,
  liveSettings,
  openLiveSite,
  orcaTerminals,
  preparePlace,
  type ProjectGit,
  readTarget,
  Refused,
  requireNoSession,
  startOpenCode,
} from "./acceptance-live-site.ts";
import {
  acceptRoute,
  acceptStudy,
  type Installation,
  type RouteFailure,
  type Steps,
} from "./acceptance.ts";

/** Collect what the record needs, and the project whose target branch it names. */
type Progress = RecordedProgress & {
  /** Supply the project once it exists. */
  project: ProjectGit | null;
};

/** Hold what one run depends on. */
type Run = {
  /** Supply the decoded arguments. */
  readonly choices: Effect.Success<ReturnType<typeof readArguments>>;

  /** Name the prepared home by its real path. */
  readonly home: string;

  /** Name the private directory of the run by its real path. */
  readonly directory: string;

  /** Receive what happened so far. */
  readonly progress: Progress;
};

/** Receive the meter of this run. */
type Meter = ReturnType<typeof requestMeter>;

/** Hold what the terminal shows at the end. The level `error` also gives the exit code 1. */
type LastLine = {
  /** Supply the text. */
  readonly message: string;

  /** Select the output. */
  readonly level: "log" | "error";
};

/** Abort the whole program on a signal. Its scopes then remove everything that it started. */
const stopping = new AbortController();

/** Hold the last line of a run once its record exists. No later signal changes it. */
let recorded: LastLine | undefined;

/** Name the file with everything that the host program can leave open. */
function keptPathOf({ directory }: Run) {
  return join(directory, "kept.json");
}

/** Take a refusal of the person as an end. Every other failure stays one. */
const acceptRefusal = Effect.fn(function* (failure: RouteFailure, { decisions }: Progress) {
  const outcome = refusalOf(failure, decisions);

  if (!outcome) {
    return yield* Effect.fail(failure);
  }

  return {
    outcome,
    evidence: [],
  } satisfies RouteReport;
});

/** Take the route and, only after a delivered change, the study. */
const takeWork = Effect.fn(function* (
  installation: Installation,
  steps: Steps,
  { requireOneTurnLeft }: Meter,
  progress: Progress,
) {
  /** Decide whether the person ended the route. */
  function endRoute(failure: RouteFailure) {
    return acceptRefusal(failure, progress);
  }

  const route = yield* acceptRoute(installation, steps).pipe(
    Effect.map(describeRoute),
    Effect.catch(endRoute),
  );

  progress.route = route;

  if (route.outcome !== "Integrated") {
    return "refused" as const;
  }

  progress.phase = "study";

  yield* requireOneTurnLeft;

  const { reference } = yield* acceptStudy(installation);

  progress.study = reference.digest;

  return "accepted" as const;
});

/** End every wait for the person, stop all sessions and note whether their count is complete. */
const endWork = Effect.fn(function* (
  waiting: AbortController,
  { settle }: Meter,
  progress: Progress,
) {
  // Settling can take 45 seconds, and no answer may count any more in that time.
  waiting.abort();

  const settled = yield* Effect.exit(settle);

  progress.requestsComplete = Exit.isSuccess(settled);
});

/**
 * Start the real services and, unless the run is dry, let agent and person work. The services live
 * until the scope of the caller closes.
 */
const runLive = Effect.fn(function* (run: Run) {
  const { choices, home, directory, progress } = run;

  const { model, limit, account } = choices;

  const place = preparePlace(directory);

  progress.project = place;

  const settings = liveSettings({
    study: place.study.directory,
    model,
    steps: turnLimit(limit),
  });

  const service = yield* startOpenCode(home, place.directory, settings);

  progress.openCode = service.version;

  yield* requireNoSession(service.client);

  progress.phase = "model";

  yield* awaitModel(service.client, place.directory, model);

  if (choices.dry) {
    return "dry" as const;
  }

  const meter = requestMeter(service.client, limit);

  progress.requests = meter.counts;

  progress.phase = "connect";

  const site = yield* openLiveSite(place, service, model, meter.total);

  const { installation, steps } = yield* connectSite(site, DIRECTION, orcaTerminals);

  // The fixture keeps the items only in memory, where a lost program would take them along.
  const durable = {
    ...installation,
    keep: keepInFile(keptPathOf(run), progress.kept),
  };

  // The route awaits the person as a promise, which only this signal can end early.
  const waiting = new AbortController();

  const person = askPerson({
    directory,
    account,
    closing: waiting.signal,
    tell,
  });

  progress.phase = "plan";

  const work = takeWork(durable, personalSteps(steps, person, progress), meter, progress);

  /** Stop and count at every end: after a success, a failure or a signal. */
  function finish() {
    return endWork(waiting, meter, progress);
  }

  return yield* meter.bounded(work).pipe(Effect.onExit(finish));
});

/** Describe the route if the run had a project. */
function describeTarget({ project, route }: Progress) {
  return project ? reportRoute(route, readTarget(project)) : null;
}

/** Tell the operator where to look after a run that stopped with something open. */
function reportKept(run: Run, { failure }: EndReport) {
  const isOpen = failure !== null && run.progress.kept.size > 0;

  if (isOpen) {
    tell(`Kept items to inspect: ${keptPathOf(run)}`);
  }
}

/** Explain why something stopped. Only the text of a refusal is known to be public. */
function explain(error: unknown, tag: string) {
  return error instanceof Refused ? `Refused: ${error.reason}` : `Stopped: ${tag}`;
}

/** Name the recorded end for the terminal, with the same kind of error as in the record. */
function lastLineOf({ outcome, failure }: EndReport, work: Exit.Exit<End, unknown>): LastLine {
  if (!failure) {
    return {
      message: `Outcome: ${outcome}`,
      level: "log",
    };
  }

  if (outcome === "interrupted") {
    return {
      message: "Interrupted",
      level: "error",
    };
  }

  // Only the work can be refused. After its success the record names another error by its tag.
  const error = Exit.isFailure(work) ? Cause.squash(work.cause) : undefined;

  return {
    message: explain(error, failure.tag),
    level: "error",
  };
}

/** Carry out the run and write its record once everything that it started is gone. */
const recordRun = Effect.fn(function* (run: Run, revision: string, versions: RunFacts["versions"]) {
  const { choices, directory, progress } = run;

  const startedAt = new Date().toISOString();

  /** Write the record and tell where it is. */
  function writeRecord(end: EndReport) {
    const path = join(directory, "record.json");

    const record = buildRecord({
      revision,
      startedAt,
      endedAt: new Date().toISOString(),
      end,
      versions,
      model: formatModel(choices.model),
      limit: choices.limit,
      route: describeTarget(progress),
      progress,
    });

    writePrivately(path, record);

    tell(`Record: ${path}`);
  }

  return yield* Effect.uninterruptibleMask(
    /** Let only the work itself be interrupted, so that every end leaves a record. */
    function recordEveryEnd(restore) {
      return Effect.gen(
        /** Do the work, close its services, check the checkout again and write the record. */
        function* runAndRecord() {
          const scope = yield* Scope.make();

          const work = yield* Effect.exit(restore(Scope.provide(runLive(run), scope)));

          // A signal during the cleanup did not stop the work, so look before the services close.
          const isStopped = stopping.signal.aborted;

          const release = yield* Effect.exit(Scope.close(scope, work));

          const checkout = yield* Effect.exit(requireSameRevision(revision));

          const end = describeEnd({
            work,
            release,
            checkout,
            isStopped,
            lastSeen: progress.phase,
          });

          // A record that cannot be written must not hide the open items.
          reportKept(run, end);

          writeRecord(end);

          recorded = lastLineOf(end, work);

          return recorded;
        },
      );
    },
  );
});

/** Collect the version of every program except OpenCode, which tells its own once it runs. */
const readVersions = Effect.fn(function* (orca: string, postgres: string) {
  return {
    bun: process.versions.bun ?? null,
    node: versionOf("node"),
    git: versionOf("git"),
    postgres,
    orca: yield* readOrcaVersion(orca),
  };
});

/** Refuse what can be refused, then create the directory and begin. */
const main = Effect.gen(
  /** Check everything that needs no service, and give the run its database. */
  function* acceptLive() {
    const choices = yield* readArguments(process.argv.slice(2));

    yield* requireLaunch();

    const revision = yield* requireRevision();

    const binary = yield* requireOrca();

    const home = yield* findHome(choices.home);

    const directory = yield* locateRun(choices.run);

    const settings = yield* takeDatabase();

    const work = Effect.gen(
      /** Begin only with an unused database. */
      function* beginRun() {
        // A refusal must leave no directory, because the next try refuses one that exists.
        const postgres = yield* requireUnused();

        const versions = yield* readVersions(binary, postgres);

        mkdirSync(directory, {
          mode: 0o700,
        });

        const run: Run = {
          choices,
          home,
          directory,
          progress: {
            ...emptyProgress(),
            project: null,
          },
        };

        return yield* recordRun(run, revision, versions);
      },
    );

    const database = PgClient.layer({
      ...settings,
      host: "127.0.0.1",
      connectTimeout: "5 seconds",
    });

    return yield* Effect.provide(work, database);
  },
);

/** Describe a program that stopped before it had a record. */
function explainUnrecorded(cause: Cause.Cause<unknown>): LastLine {
  const error = Cause.squash(cause);

  return {
    message: stopping.signal.aborted ? "Interrupted" : explain(error, tagOf(error)),
    level: "error",
  };
}

/** Choose the last line. A late signal fails the program, but the recorded end stays. */
function chooseLastLine(result: Exit.Exit<LastLine, unknown>) {
  if (Exit.isSuccess(result)) {
    return result.value;
  }

  return recorded ?? explainUnrecorded(result.cause);
}

/** Begin the orderly end of the program. Another signal changes nothing. */
function stop() {
  stopping.abort();
}

// A closed terminal sends SIGHUP, which would otherwise end the program without a record.
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.on(signal, stop);
}

const result = await Effect.runPromiseExit(main, {
  signal: stopping.signal,
});

const { message, level } = chooseLastLine(result);

tell(message, level);

// Only the ends `dry`, `accepted` and `refused` count as a success of the program.
process.exitCode = level === "error" ? 1 : 0;
