/**
 * The files of a study: the state of the project and of the directory that it accepts at its start,
 * the copies that it makes, and the one file that its agent leaves. Each case spoils one of them.
 * Most require the exact stop, and the case of the occupied copy requires the failure of the file
 * system. The passing side of all of them stands in `acceptance-study.test.ts`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { acceptStudy, type Installation, type StopReason } from "./acceptance.ts";
import {
  editTrackedFile,
  expectNoStudyBegun,
  expectStopped,
  requireStop,
} from "./acceptance-checks-fixture.ts";
import { openAcceptance } from "./acceptance-fixture.ts";
import {
  findingsIn,
  requireFirst,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  storedTexts,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { findingsNameIn, isFindingsFile } from "./acceptance-study-fixture.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

/** The program reads no findings file beyond this size, see `runtime/regular-file.ts`. */
const MEBIBYTE = 1024 * 1024;

/** Leave an uncommitted change in the project. */
function editProject({ site }: World) {
  editTrackedFile(site.directory);
}

/** Put a file into the directory of the study. */
function fillStudyDirectory({ installation }: World) {
  writeFileSync(join(installation.study.directory, "notes.txt"), "left by someone else");
}

/** Name each state that stops a study before it stores anything. */
const spoiledStudies: {
  /** Complete the title of the case. */
  readonly name: string;

  /** Name the reason of the stop. */
  readonly reason: StopReason;

  /** Bring the installation into this state. */
  readonly spoil: (world: World) => void;
}[] = [
  {
    name: "a project with an uncommitted change",
    reason: "WorkChanged",
    spoil: editProject,
  },
  {
    name: "a directory that is not empty",
    reason: "Misconfigured",
    spoil: fillStudyDirectory,
  },
];

/** Require that the directory holds the same files as before. */
function expectSameFiles(directory: string, files: readonly string[]) {
  expect(readdirSync(directory)).toEqual(files);
}

/** Start a study in a spoiled state and require that it neither stores nor copies anything. */
const refusedStart = Effect.fn(function* (spoil: (world: World) => void, reason: StopReason) {
  const world = yield* openAcceptance("terminal");

  spoil(world);

  const { directory } = world.installation.study;

  const files = readdirSync(directory);

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectStopped(stopped, "study", reason);

  yield* expectNoStudyBegun(world);

  expectSameFiles(directory, files);
});

/**
 * Find the file in the place of the findings, without which a refusal would show nothing. The agent
 * or the case has made it.
 */
function findingsFile({ study }: Installation) {
  const name = readdirSync(study.directory).find(isFindingsFile);

  if (name === undefined) {
    throw Error("The study directory holds no findings file");
  }

  return join(study.directory, name);
}

/** Require that the study refused what stood in place of its findings, and stored no findings. */
function expectRefusedFindings(stopped: unknown, stored: readonly string[]) {
  expectStopped(stopped, "study", "NotAccepted");

  expect(findingsIn(stored)).toEqual([]);
}

/** Report each request that names the file where the agent of the study shall write. */
function onFindingsPath({ installation, site }: World, report: (path: string) => void) {
  site.scriptModel(
    /** Watch every request of the model in front of the usual script. */
    function scriptReport(usual) {
      /** Report the file, then answer as usual. */
      return function respond(body) {
        const name = findingsNameIn(body);

        if (name !== undefined) {
          report(join(installation.study.directory, name));
        }

        return usual(body);
      };
    },
  );
}

/** Require a file of the findings that is larger than the program reads. */
function expectOversized(file: string) {
  expect(statSync(file).size).toBeGreaterThan(MEBIBYTE);
}

/**
 * Let the agent leave more than the program reads. The findings are valid and short, and only their
 * file is too large. A tool call with this much text would make OpenCode compact the session.
 */
const oversizedStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const paths: string[] = [];

  /** Remember the path that a request names. */
  function notePath(path: string) {
    paths.push(path);
  }

  onFindingsPath(world, notePath);

  /** Write the file without a tool call and finish the turn. */
  function leaveLargeFile(findings: unknown) {
    const path = requireFirst(paths.slice(-1), "a request that names the file of the findings");

    writeFileSync(path, `${JSON.stringify(findings)}${" ".repeat(MEBIBYTE)}`);

    return undefined;
  }

  world.answerStudy(leaveLargeFile);

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectRefusedFindings(stopped, yield* storedTexts());

  expectOversized(findingsFile(world.installation));
});

/** Require a link in the place of the findings, which the study has not replaced. */
function expectKeptLink(file: string) {
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
}

/** Require a refusal whose stop repeats nothing of the text behind the link. */
function expectUnquotedTarget(stopped: unknown, target: string) {
  const { cause, message } = requireStop(stopped);

  expect(String(cause)).not.toContain(target);

  expect(message).not.toContain(target);
}

/**
 * Put a link to valid findings outside the study directory where the agent shall write, as soon as a
 * request names the file. The agent writes nothing.
 */
const linkedStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const { directory } = world.installation.study;

  const outside = join(dirname(directory), "outside.json");

  const paths: string[] = [];

  const targets: string[] = [];

  /** Remember the path that a request names. */
  function notePath(path: string) {
    paths.push(path);
  }

  onFindingsPath(world, notePath);

  /** Write the findings outside, link to them and finish the turn. */
  function linkOutside(findings: unknown) {
    const path = requireFirst(paths.slice(-1), "a request that names the file of the findings");

    const text = JSON.stringify(findings);

    writeFileSync(outside, text);

    targets.push(text);

    if (!existsSync(path)) {
      symlinkSync(outside, path);
    }

    return undefined;
  }

  world.answerStudy(linkOutside);

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectRefusedFindings(stopped, yield* storedTexts());

  expectKeptLink(findingsFile(world.installation));

  expectUnquotedTarget(stopped, requireFirst(targets, "findings behind the link"));
});

/**
 * Open a pipe for writing after the limit of the test. A program that waits for a writer then goes on
 * and fails the limit, where it would otherwise block the whole suite.
 */
function startLateWriter(path: string) {
  const script = `const [, path, delay] = process.argv;
setTimeout(() => require("node:fs").writeFileSync(path, ""), Number(delay));`;

  return spawn(process.execPath, ["-e", script, path, String(ROUTE_TIMEOUT_MS)]);
}

/** Finish the turn of the agent without a write, which would fill a pipe. */
function writeNothing() {
  return undefined;
}

/** Put a pipe where the agent of the study shall write, as soon as a request names the file. */
const leavePipeForFindings = Effect.fn(function* (world: World) {
  const writers: ChildProcess[] = [];

  /** Stop every late writer. */
  function stopWriters() {
    for (const writer of writers) {
      writer.kill();
    }
  }

  /** Stop the writers when the scope closes. */
  function stopAtEnd() {
    return Effect.sync(stopWriters);
  }

  yield* Effect.addFinalizer(stopAtEnd);

  /** Make the pipe once. */
  function leavePipe(path: string) {
    if (!existsSync(path)) {
      execFileSync("mkfifo", [path]);

      writers.push(startLateWriter(path));
    }
  }

  world.answerStudy(writeNothing);

  onFindingsPath(world, leavePipe);
});

/** Require a pipe in the place of the findings. */
function expectPipe(file: string) {
  expect(statSync(file).isFIFO()).toBe(true);
}

/** Leave a pipe in place of the findings and require that the study does not wait on it. */
const pipedStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  yield* leavePipeForFindings(world);

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectRefusedFindings(stopped, yield* storedTexts());

  expectPipe(findingsFile(world.installation));
});

/** Leave another file as soon as somebody reads the pipe, and only then hand over the document. */
function startOccupyingWriter(pipe: string, occupied: string) {
  const script = 'exec 3> "$1"; printf foreign > "$2"; printf document >&3';

  return spawn("/bin/sh", ["-c", script, "sh", pipe, occupied]);
}

/** Require that the copy failed on the existing file, which stays. */
function expectKeptFile(failure: unknown, occupied: string) {
  expect(failure).toMatchObject({
    cause: {
      code: "EEXIST",
    },
  });

  expect(readFileSync(occupied, "utf8")).toBe("foreign");
}

/**
 * Let another program take the place of a copy. The study opens its document only after it found the
 * directory empty, so a pipe as the document fixes the moment in which the other file appears.
 */
const occupiedCopy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const { study } = world.installation;

  const document = join(dirname(study.directory), "document.md");

  const occupied = join(study.directory, "source-1.md");

  execFileSync("mkfifo", [document]);

  const writer = startOccupyingWriter(document, occupied);

  /** Stop the writer, which waits if the study never opens the pipe. */
  function stopWriter() {
    writer.kill();
  }

  /** Stop the writer when the scope closes. */
  function stopAtEnd() {
    return Effect.sync(stopWriter);
  }

  yield* Effect.addFinalizer(stopAtEnd);

  const installation: Installation = {
    ...world.installation,
    study: {
      ...study,
      sources: [document],
    },
  };

  const failure = yield* Effect.flip(acceptStudy(installation));

  expectKeptFile(failure, occupied);

  expect(world.studyRequests()).toBe(0);
});

postgresSuite("Files of a study", (fixture) => {
  const run = scenarioRunner(fixture);

  test.for(spoiledStudies)(
    "a study refuses $name before it stores anything",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ spoil, reason }, { signal }) => run(refusedStart(spoil, reason), signal),
  );

  test(
    "a study refuses a link in place of its findings",
    ({ signal }) => run(linkedStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study refuses a findings file of more than 1 MiB",
    ({ signal }) => run(oversizedStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study refuses a pipe in place of its findings without waiting for a writer",
    ({ signal }) => run(pipedStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study keeps a file that another program leaves after its directory was found empty",
    ({ signal }) => run(occupiedCopy(), signal),
    ROUTE_TIMEOUT_MS,
  );
});
