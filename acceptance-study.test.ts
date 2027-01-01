/**
 * A study on its own: an agent reads the declared sources and leaves findings, which the host stores
 * as an artifact without a change of the project. The first case is the allowed path of every refusal.
 *
 * The second suite holds the one case of the route that observes a working session, because it shares
 * the hidden replies with two cases of the study.
 */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import {
  acceptRoute,
  acceptStudy,
  type Change,
  type Installation,
  type Integrated,
  type Kept,
  type Rejected,
  type Studied,
  type StudyRequest,
} from "./acceptance.ts";
import {
  editTrackedFile,
  expectNoStudyBegun,
  expectOperatorUnmoved,
  expectStopped,
  holdAgents,
  loseText,
  storedExecutions,
  toolsOf,
  writeAttributes,
} from "./acceptance-checks-fixture.ts";
import { connectSite, installSchema, openAcceptance, openSite } from "./acceptance-fixture.ts";
import {
  findingsIn,
  keptExecutions,
  kindOf,
  observeSteps,
  readEvidence,
  referencedDigest,
  reopen,
  requireFirst,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  storedTexts,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { checkoutsOf, layout, type Site } from "./acceptance-site.ts";
import { fileDigest, type StudyAnswer } from "./acceptance-study-fixture.ts";
import type { HarnessHost } from "./harness.ts";
import { interceptedOptions, rewritingReplies } from "./runtime/transport-fixture.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";

/** The instructions of the study allow findings with this many characters and no more. */
const FINDINGS_LIMIT = 2500;

/** A brief and the input of a tool have at most this many characters. */
const TEXT_LIMIT = 4096;

/** Describe one finding of a study. */
type StudyFinding = Studied["artifact"]["result"]["artifact"]["findings"][number];

/** Take the source of one citation. */
function sourceOf({ source }: StudyFinding["citations"][number]) {
  return source;
}

/** Take the sources that one finding cites. */
function citedSources({ citations }: StudyFinding) {
  return citations.map(sourceOf);
}

/** List the declared sources that no finding cites. */
function uncitedSources({ protocol, result }: Studied["artifact"]) {
  const cited = result.artifact.findings.flatMap(citedSources);

  /** Recognize a declared source that no citation repeats. */
  function isUncited(declared: (typeof protocol.sources)[number]) {
    /** Recognize a citation of this source. */
    function cites(source: (typeof cited)[number]) {
      return isDeepStrictEqual(source, declared);
    }

    return !cited.some(cites);
  }

  return protocol.sources.filter(isUncited);
}

/** Recognize the stored text of an accepted study. */
const decodeStudyText = S.decodeUnknownOption(
  S.fromJsonString(
    S.Struct({
      /** Only an accepted study carries this tag. */
      _tag: S.Literal("research"),
    }),
  ),
);

/** Recognize a text that decodes as an accepted study. */
function isStudyText(text: string) {
  return decodeStudyText(text)._tag === "Some";
}

/** Keep the texts that are accepted studies. */
function studiesIn(texts: readonly string[]) {
  return texts.filter(isStudyText);
}

/**
 * Require that the project has no new ref, checkout or approval.
 * No public function lists the approvals of a project, so this reads their table.
 */
const expectNoWrite = Effect.fn(function* (world: World, refs: readonly string[]) {
  const sql = yield* SqlClient.SqlClient;

  expect(world.refs()).toEqual(refs);

  expect(checkoutsOf(world.site)).toHaveLength(1);

  expect(yield* sql`select approval_id from tessera_approvals`).toEqual([]);

  expectOperatorUnmoved(world.site);
});

/** Keep what a study on its own left. */
type StandaloneStudy = {
  /** List the refs before the study. */
  readonly refs: readonly string[];

  /** Supply the accepted study. */
  readonly studied: Studied;

  /** List what the host kept. */
  readonly kept: readonly Kept[];

  /** Count the model requests of the study. */
  readonly requests: number;

  /** Supply the stored artifact as a new connection reads it. */
  readonly reread: string;

  /** Supply each cited source as both clients read it after the new connection. */
  readonly sources: readonly string[];
};

/** Read one document as text. */
function documentText(path: string) {
  return readFileSync(path, "utf8");
}

/**
 * Require cited documents, one harness for the agent and one for its findings, and no write to the
 * project. The stored texts and executions are also what the stopped studies must not leave.
 */
const expectStandaloneStudy = Effect.fn(function* (
  world: World,
  { refs, studied, kept, requests, reread, sources }: StandaloneStudy,
) {
  expect(requests).toBeGreaterThan(0);

  expect(uncitedSources(studied.artifact)).toEqual([]);

  // The sources that the findings cite are the bytes of the two documents.
  expect(studied.artifact.protocol.sources.map(referencedDigest)).toEqual(
    world.installation.study.sources.map(fileDigest),
  );

  expect(sources).toEqual(world.installation.study.sources.map(documentText));

  const stored = yield* storedTexts();

  expect(findingsIn(stored)).toHaveLength(1);

  expect(studiesIn(stored)).toHaveLength(1);

  expect(kept.map(kindOf)).toEqual(["Harness", "Harness"]);

  const executions = yield* storedExecutions();

  expect(keptExecutions(kept).toSorted()).toEqual(executions.toSorted());

  yield* expectNoWrite(world, refs);

  expect(JSON.parse(reread)).toEqual(studied.artifact);
});

/** Run the study on its own and read its result and sources after a new connection. */
const standaloneStudy = Effect.fn(function* (fixture: DatabaseFixture) {
  const world = yield* openAcceptance("terminal");

  const refs = world.refs();

  const studied = yield* acceptStudy(world.installation);

  const kept = world.kept();

  const requests = world.studyRequests();

  const again = yield* reopen(world.site, "terminal", fixture);

  const reread = yield* readEvidence(again.steps, studied.reference);

  /** Read one cited source through both clients. */
  function readSource(source: (typeof studied.artifact.protocol.sources)[number]) {
    return readEvidence(again.steps, source);
  }

  const sources = yield* Effect.forEach(studied.artifact.protocol.sources, readSource);

  yield* expectStandaloneStudy(world, {
    refs,
    studied,
    kept,
    requests,
    reread,
    sources,
  }).pipe(Effect.provideService(SqlClient.SqlClient, again.sql));
});

/** Spread the padding over this many texts, so that each one stays short. */
const UNCERTAINTIES = 16;

/** List the lengths of the uncertainties, which together have a total number of characters. */
function sharesOf(total: number) {
  const share = Math.floor(total / UNCERTAINTIES);

  /** Give the last text what the division leaves over. */
  function lengthAt(_: unknown, at: number) {
    return at === UNCERTAINTIES - 1 ? total - share * (UNCERTAINTIES - 1) : share;
  }

  return Array.from(
    {
      length: UNCERTAINTIES,
    },
    lengthAt,
  );
}

/** Write one uncertainty of exactly this length. */
function uncertaintyOf(length: number, at: number) {
  return `Uncertainty ${at} `.padEnd(length, "x");
}

/** Make the JSON text of the findings exactly this long, each text and the object well formed. */
function findingsOfLength(length: number): StudyAnswer {
  /** Pad the usual findings with uncertainties up to the length. */
  return function padFindings(findings) {
    const empty = JSON.stringify({
      ...findings,
      uncertainties: [],
    });

    // Each text adds two quotation marks, and each but the first one a comma.
    const punctuation = 3 * UNCERTAINTIES - 1;

    const uncertainties = sharesOf(length - empty.length - punctuation).map(uncertaintyOf);

    return {
      ...findings,
      uncertainties,
    };
  };
}

/** Take the length of one stored text. */
function lengthOf({ length }: string) {
  return length;
}

/** Require an accepted study whose stored findings are exactly as long as the limit. */
function expectFullFindings(stored: readonly string[]) {
  expect(findingsIn(stored).map(lengthOf)).toEqual([FINDINGS_LIMIT]);

  expect(studiesIn(stored)).toHaveLength(1);
}

/** Let the agent leave the longest findings that the study accepts. */
const fullStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  world.answerStudy(findingsOfLength(FINDINGS_LIMIT));

  yield* acceptStudy(world.installation);

  expectFullFindings(yield* storedTexts());
});

/** Name what the agent leaves in each study that is refused. */
const refusedAnswers: {
  /** Complete the title of the case. */
  readonly name: string;

  /** Supply what the model writes. */
  readonly answer: StudyAnswer;

  /** Count the findings that are stored before the refusal. */
  readonly storedFindings: number;
}[] = [
  {
    name: "an uncited source",
    // The first finding cites the first document alone.
    /** Drop every finding after the first one. */
    answer: (findings) => ({
      ...findings,
      findings: findings.findings.slice(0, 1),
    }),
    // Only the research route sees the missing citation, and it judges stored findings.
    storedFindings: 1,
  },
  {
    name: "a missing file",
    /** Write no file. */
    answer: () => undefined,
    storedFindings: 0,
  },
  {
    name: "text that is no JSON",
    /** Write a sentence instead of an object. */
    answer: () => "The operator compares the inventory.",
    storedFindings: 0,
  },
  {
    // One character more than the accepted study of `fullStudy`.
    name: "too long findings",
    answer: findingsOfLength(FINDINGS_LIMIT + 1),
    storedFindings: 0,
  },
];

/** Require a study that was not accepted, with this many stored findings. */
function expectRefusedStudy(stopped: unknown, stored: readonly string[], storedFindings: number) {
  expectStopped(stopped, "study", "NotAccepted");

  expect(findingsIn(stored)).toHaveLength(storedFindings);

  expect(studiesIn(stored)).toEqual([]);
}

/** Let the agent leave findings that the study cannot accept. */
const refusedStudy = Effect.fn(function* (answer: StudyAnswer, storedFindings: number) {
  const world = yield* openAcceptance("terminal");

  world.answerStudy(answer);

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectRefusedStudy(stopped, yield* storedTexts(), storedFindings);
});

/** Describe the findings as the model writes them. */
type WrittenFindings = Parameters<StudyAnswer>[0];

/** Describe one finding as the model writes it. */
type WrittenFinding = WrittenFindings["findings"][number];

/** Each one takes two characters in the findings and four in the input of the storing tool. */
const QUOTATION_MARKS = 950;

/** Keep the source of a citation with the shortest locator. */
function shortCitation({ source }: WrittenFinding["citations"][number]) {
  return {
    source,
    locator: "l",
  };
}

/** Keep every citation of a finding with the shortest texts. */
function shortFinding({ citations }: WrittenFinding) {
  return {
    claim: "c",
    citations: citations.map(shortCitation),
  };
}

/** Keep the texts short and add one uncertainty of quotation marks, which escaping doubles. */
function quotedFindings(findings: WrittenFindings) {
  return {
    ...findings,
    approaches: ["a"],
    findings: findings.findings.map(shortFinding),
    uncertainties: ['"'.repeat(QUOTATION_MARKS)],
    hypotheses: ["h"],
  };
}

/** Require findings within their own limit whose storing input is over the limit of a tool. */
function expectUnstorableText(text: string) {
  expect(text.length).toBeLessThanOrEqual(FINDINGS_LIMIT);

  const input = JSON.stringify({
    content: text,
  });

  expect(input.length).toBeGreaterThan(TEXT_LIMIT);
}

/** Require a refusal before any execution beside the one of the agent. */
function expectUnstoredFindings(
  stopped: unknown,
  stored: readonly string[],
  executions: readonly string[],
) {
  expectRefusedStudy(stopped, stored, 0);

  expect(executions).toHaveLength(1);
}

/** Let the agent leave findings that are short enough but too long for the storing tool. */
const unstorableStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const written: string[] = [];

  world.answerStudy(
    /** Remember the text of the findings, then write them. */
    function writeQuoted(findings) {
      const answer = quotedFindings(findings);

      written.push(JSON.stringify(answer));

      return answer;
    },
  );

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectUnstorableText(requireFirst(written, "findings of the agent"));

  expectUnstoredFindings(stopped, yield* storedTexts(), yield* storedExecutions());
});

/** Require a stop for the changed project before any findings were stored. */
function expectChangedProject(stopped: unknown, stored: readonly string[]) {
  expectStopped(stopped, "study", "WorkChanged");

  expect(findingsIn(stored)).toEqual([]);

  expect(studiesIn(stored)).toEqual([]);
}

/** Change the project while the agent of the study answers correctly. */
const studyOfChangedProject = Effect.fn(function* (change: (site: World["site"]) => void) {
  const world = yield* openAcceptance("terminal");

  world.answerStudy(
    /** Change the project, then write the usual findings. */
    function changeThenAnswer(findings) {
      change(world.site);

      return findings;
    },
  );

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectChangedProject(stopped, yield* storedTexts());
});

/** Edit the tracked file. */
function editFile({ directory }: Pick<Site, "directory">) {
  editTrackedFile(directory);
}

/** Add a file that Git does not track yet. */
function addUntrackedFile({ directory }: Pick<Site, "directory">) {
  writeFileSync(join(directory, "untracked.txt"), "left by the agent");
}

/** Add a branch, which changes a ref and no file. */
function addBranch({ git }: Pick<Site, "git">) {
  git("branch", "extra");
}

/** Detach `HEAD` at a new commit of the same tree, which changes neither a ref nor a file. */
function detachHead({ git }: Pick<Site, "git">) {
  const author = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];

  const commit = git(...author, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "same tree");

  git("checkout", "--quiet", "--detach", commit);
}

/** Name each further kind of change that the comparison of the project has to see. */
const projectChanges = [
  {
    name: "a new untracked file",
    change: addUntrackedFile,
  },
  {
    name: "a new branch",
    change: addBranch,
  },
  {
    name: "a detached HEAD on another commit",
    change: detachHead,
  },
];

/** Define a filter whose command leaves a marker in the Git directory when Git runs it. */
const FILTER_SETTINGS = '\n[filter "spy"]\n\tclean = "touch .git/filter-ran && cat"\n';

/** Name the new file that Git is told to overlook. */
const HIDDEN_FILE = "hidden.txt";

/** Locate the marker of the filter. */
function filterMarker({ directory }: Pick<Site, "directory">) {
  return join(directory, ".git", "filter-ran");
}

/** Locate the hook that Git runs after a checkout. */
function checkoutHook({ directory }: Pick<Site, "directory">) {
  return join(directory, ".git", "hooks", "post-checkout");
}

/** Add the filter to the configuration of the project. */
function defineFilter({ directory }: Pick<Site, "directory">) {
  appendFileSync(join(directory, ".git", "config"), FILTER_SETTINGS);
}

/** Give the tracked file the filter, and an old time so that Git reads its content again. */
function assignFilter(site: Pick<Site, "directory">) {
  writeAttributes(site, `${layout.tracked} filter=spy\n`);

  const old = new Date("2000-01-01T00:00:00Z");

  utimesSync(join(site.directory, layout.tracked), old, old);
}

/** Add an executable hook. */
function addHook(site: Pick<Site, "directory">) {
  mkdirSync(dirname(checkoutHook(site)), {
    recursive: true,
  });

  writeFileSync(checkoutHook(site), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
}

/** Add a file and exclude it, so that no status names it. */
function hideNewFile({ directory }: Pick<Site, "directory">) {
  writeFileSync(join(directory, HIDDEN_FILE), "left by the agent");

  const information = join(directory, ".git", "info");

  mkdirSync(information, {
    recursive: true,
  });

  appendFileSync(join(information, "exclude"), `\n${HIDDEN_FILE}\n`);
}

/** Leave the project as it was prepared. */
function prepareNothing() {}

/** Require that the status of the test ran the filter, so that the study could have run it too. */
function expectRunnableFilter(site: Pick<Site, "directory">) {
  expect(existsSync(filterMarker(site))).toBe(true);
}

/** Require a hook that Git can run. */
function expectRunnableHook(site: Pick<Site, "directory">) {
  expect(statSync(checkoutHook(site)).mode & 0o111).not.toBe(0);
}

/** Require a new file that the status does not name. */
function expectHiddenFile({ directory }: Pick<Site, "directory">, status: string) {
  expect(status).toBe("");

  expect(existsSync(join(directory, HIDDEN_FILE))).toBe(true);
}

/** Describe a change in the Git directory of the project. */
type SettingsChange = {
  /** Complete the title of the case. */
  readonly name: string;

  /** Change the project before the study. */
  readonly prepare: (site: Pick<Site, "directory">) => void;

  /** Change the Git directory while the agent answers. */
  readonly write: (site: Pick<Site, "directory">) => void;

  /** Judge the project and its status after the study. */
  readonly expectControl: (site: Pick<Site, "directory">, status: string) => void;
};

/** Name each change of Git settings that the study has to see without running anything. */
const settingsChanges: SettingsChange[] = [
  {
    name: "a new filter",
    prepare: assignFilter,
    write: defineFilter,
    expectControl: expectRunnableFilter,
  },
  {
    name: "a new attribute of a filter",
    prepare: defineFilter,
    write: assignFilter,
    expectControl: expectRunnableFilter,
  },
  {
    name: "a new hook",
    prepare: prepareNothing,
    write: addHook,
    expectControl: expectRunnableHook,
  },
  {
    name: "a hidden file",
    prepare: prepareNothing,
    write: hideNewFile,
    expectControl: expectHiddenFile,
  },
];

/** Require the stop for the changed project, and that the study ran no filter. */
function expectUnrunChange(stopped: unknown, stored: readonly string[], hasRun: boolean) {
  expectChangedProject(stopped, stored);

  expect(hasRun).toBe(false);
}

/** Change the Git directory while the agent answers, then read the status of the project. */
const changedSettingsStudy = Effect.fn(function* ({
  prepare,
  write,
  expectControl,
}: SettingsChange) {
  const world = yield* openAcceptance("terminal");

  prepare(world.site);

  world.answerStudy(
    /** Change the Git directory, then write the usual findings. */
    function writeThenAnswer(findings) {
      write(world.site);

      return findings;
    },
  );

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  expectUnrunChange(stopped, yield* storedTexts(), existsSync(filterMarker(world.site)));

  // This status is the positive control: it runs a filter that the project now has.
  const status = world.site.git("status", "--porcelain", "--untracked-files=all");

  expectControl(world.site, status);
});

/** Let a case refuse every later access to the harness. */
function refusable(harness: HarnessHost) {
  let isRefused = false;

  const wrapped: HarnessHost = {
    ...harness,

    /** Answer like the host until the access is refused. */
    allow: (key, action) => !isRefused && harness.allow(key, action),
  };

  /** Refuse every later access. */
  function refuse() {
    isRefused = true;
  }

  return {
    harness: wrapped,
    refuse,
  };
}

/** Require the stop for the changed project, with the failure of the harness as its cause. */
function expectChangeOverFailure(stopped: unknown, stored: readonly string[]) {
  expectChangedProject(stopped, stored);

  expect(stopped).toMatchObject({
    cause: {
      _tag: "HarnessBlocked",
    },
  });
}

/** Change the project and make the harness of the agent fail in the same study. */
const changedAndFailedStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const { harness, refuse } = refusable(world.installation.harness);

  world.answerStudy(
    /** Edit the tracked file and refuse the harness, then write the usual findings. */
    function editAndRefuse(findings) {
      editTrackedFile(world.site.directory);

      refuse();

      return findings;
    },
  );

  const installation: Installation = {
    ...world.installation,
    harness,
  };

  const stopped = yield* Effect.flip(acceptStudy(installation));

  expectChangeOverFailure(stopped, yield* storedTexts());
});

/** Build the verdict that fails a stage. */
function failedVerdict() {
  return {
    status: "failed",
    reference: "failed-by-the-test",
  };
}

/** Judge every agent stage as failed and leave the other stages to the host. */
function failingAgents(harness: HarnessHost): HarnessHost {
  return {
    ...harness,

    /** Fail an agent stage, and judge any other stage like the host. */
    evaluate: (input) => (input.stage._tag === "agent" ? failedVerdict() : harness.evaluate(input)),
  };
}

/** Require a study that stored neither findings nor an artifact after its agent. */
function expectEndedAgent(stopped: unknown, stored: readonly string[]) {
  expectStopped(stopped, "study", "RunEnded");

  expect(findingsIn(stored)).toEqual([]);

  expect(studiesIn(stored)).toEqual([]);
}

/** Let the agent write its findings and still end without success. */
const failedStudyAgent = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const installation: Installation = {
    ...world.installation,
    harness: failingAgents(world.installation.harness),
  };

  const stopped = yield* Effect.flip(acceptStudy(installation));

  expectEndedAgent(stopped, yield* storedTexts());
});

/** Require the stop for the changed project, which also tells that the harness has ended. */
function expectChangeOverEnd(stopped: unknown, stored: readonly string[]) {
  expectChangedProject(stopped, stored);

  // A host has to know whether the agent is still open.
  expect(stopped).toMatchObject({
    cause: {
      _tag: "Ended",
    },
  });
}

/** Change the project and let the agent end without success in the same study. */
const changedAndEndedStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  world.answerStudy(
    /** Edit the tracked file, then write the usual findings. */
    function editThenAnswer(findings) {
      editTrackedFile(world.site.directory);

      return findings;
    },
  );

  const installation: Installation = {
    ...world.installation,
    harness: failingAgents(world.installation.harness),
  };

  const stopped = yield* Effect.flip(acceptStudy(installation));

  expectChangeOverEnd(stopped, yield* storedTexts());
});

/** Lose a text before the first tool call of a study, which is the one that stores its findings. */
function losingBeforeStoring(harness: HarnessHost, loss: Effect.Effect<void>): HarnessHost {
  const operations = toolsOf({
    harness,
  });

  let isDue = true;

  /** Answer like the host, after the loss where it is still due. */
  const authorize: typeof operations.authorize = (...args) => {
    const allowed = operations.authorize(...args);
    if (!isDue) {
      return allowed;
    }

    isDue = false;

    return Effect.andThen(loss, allowed);
  };

  return {
    ...harness,
    operations: {
      ...operations,
      authorize,
    },
  };
}

/** Require stored findings, missing evidence and no accepted study. */
function expectLostSource(stopped: unknown, stored: readonly string[]) {
  expect(stopped).toMatchObject({
    _tag: "EvidenceUnavailable",
  });

  // The findings show that the study reached the tool call before which the source got lost.
  expect(findingsIn(stored)).toHaveLength(1);

  expect(studiesIn(stored)).toEqual([]);
}

/** Lose one source while the findings are stored. */
const lostSource = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const sql = yield* SqlClient.SqlClient;

  const [source] = world.installation.study.sources;

  const loss = loseText(fileDigest(source)).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.orDie,
  );

  const installation: Installation = {
    ...world.installation,
    harness: losingBeforeStoring(world.installation.harness, loss),
  };

  const stopped = yield* Effect.flip(acceptStudy(installation));

  expectLostSource(stopped, yield* storedTexts());
});

/** Keep a value as it was after the first study and after the second one. */
type Repeated<A> = {
  /** Supply the value after the first study. */
  readonly first: A;

  /** Supply the value after the second study. */
  readonly afterSecond: A;
};

/** Require a refused second study that stored, kept and started nothing more than the first one. */
function expectRefusedSecondStudy(
  stopped: unknown,
  texts: Repeated<readonly string[]>,
  requests: Repeated<number>,
  kept: readonly Kept[],
) {
  expectStopped(stopped, "study", "Misconfigured");

  expect(texts.afterSecond.toSorted()).toEqual(texts.first.toSorted());

  expect(requests.first).toBeGreaterThan(0);

  expect(requests.afterSecond).toBe(requests.first);

  expect(kept.map(kindOf)).toEqual(["Harness", "Harness"]);
}

/** Run a second study in the directory that the first one has used. */
const secondStudy = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  yield* acceptStudy(world.installation);

  const firstTexts = yield* storedTexts();

  const firstRequests = world.studyRequests();

  const stopped = yield* Effect.flip(acceptStudy(world.installation));

  const texts = {
    first: firstTexts,
    afterSecond: yield* storedTexts(),
  };

  const requests = {
    first: firstRequests,
    afterSecond: world.studyRequests(),
  };

  expectRefusedSecondStudy(stopped, texts, requests, world.kept());
});

/** Name a second document with the bytes of the first one, outside the project. */
function withEqualSources({ installation, site }: World): StudyRequest {
  const [first] = installation.study.sources;

  const copy = join(dirname(site.directory), "copy.md");

  copyFileSync(first, copy);

  return {
    ...installation.study,
    sources: [first, copy],
  };
}

/** Ask a question that no brief can hold beside its sources. */
function withLongQuestion({ installation }: World): StudyRequest {
  return {
    ...installation.study,
    question: "x".repeat(TEXT_LIMIT),
  };
}

/** Name each study that the program refuses to begin. */
const misconfiguredStudies = [
  {
    name: "two sources with equal bytes",
    studyOf: withEqualSources,
  },
  {
    name: "a brief over the limit",
    studyOf: withLongQuestion,
  },
];

/** Give the study a request that it has to refuse before its first effect. */
const misconfiguredStudy = Effect.fn(function* (studyOf: (world: World) => StudyRequest) {
  const world = yield* openAcceptance("terminal");

  const installation: Installation = {
    ...world.installation,
    study: studyOf(world),
  };

  const stopped = yield* Effect.flip(acceptStudy(installation));

  expectStopped(stopped, "study", "Misconfigured");

  yield* expectNoStudyBegun(world);
});

/** Hide the working session this often before the agent may end its turn. */
const HIDDEN_REPLIES = 3;

/** The program repeats an unclear observation this often, see `MAX_UNKNOWN_STEPS` of the host. */
const UNKNOWN_RETRIES = 40;

/** The repetitions follow the one observation that read no clear state first. */
const FIRST_OBSERVATION = 1;

/** Recognize the read of the sessions that work at this moment. */
function readsActiveSessions({ method, url }: Request) {
  return method === "GET" && new URL(url).pathname === "/api/session/active";
}

/** Recognize a prompt for a session. */
function sendsPrompt({ method, url }: Request) {
  return method === "POST" && new URL(url).pathname.endsWith("/prompt");
}

/** Recognize a reply that lists the working sessions. */
const isSessionList = S.is(
  S.Struct({
    /** Receive the working sessions by their IDs. */
    data: S.Record(S.String, S.Unknown),
  }),
);

/** Recognize a reply that names at least one working session. */
function namesSession(value: unknown): value is {
  /** Receive the working sessions by their IDs. */
  readonly data: Readonly<Record<string, unknown>>;
} {
  return isSessionList(value) && Object.keys(value.data).length > 0;
}

/** Count the hidden replies and the prompts. */
type Seen = {
  /** Count the replies whose sessions were hidden. */
  hidden: number;

  /** Count the prompts for a session. */
  prompts: number;
};

/**
 * Make a handler that lists no working session in the first `limit` replies that name one, and that
 * counts into `seen`. It calls `release` with the last hidden reply.
 */
function hidingHandler(
  seen: Seen,
  limit: number,
  release: () => void,
): Parameters<typeof interceptedOptions>[1] {
  /** Recognize a member of a reply, and every reply after the limit, which stay as sent. */
  function staysAsSent(key: string) {
    return key !== "" || seen.hidden >= limit;
  }

  /** Empty the list of working sessions in a whole reply, the value of the empty key. */
  function hideSessions(key: string, value: unknown) {
    if (staysAsSent(key)) {
      return value;
    }

    if (!namesSession(value)) {
      return value;
    }

    seen.hidden += 1;

    if (seen.hidden === limit) {
      release();
    }

    return {
      ...value,
      data: {},
    };
  }

  const rewrite = rewritingReplies(readsActiveSessions, hideSessions);

  /** Count the prompts and hide the sessions. */
  return function hide(request, send) {
    if (sendsPrompt(request)) {
      seen.prompts += 1;
    }

    return rewrite(request, send);
  };
}

/**
 * Open an installation whose service hides the working session in the first `limit` replies. The
 * agents are held until the last of these replies, so that none of them can end before the program
 * has met every hidden reply.
 */
const openWithHiddenSessions = Effect.fn(function* (limit: number) {
  yield* installSchema;

  const site = yield* openSite();

  const release = yield* holdAgents(site);

  const seen: Seen = {
    hidden: 0,
    prompts: 0,
  };

  const options = interceptedOptions(site.options, hidingHandler(seen, limit, release));

  const hiding = {
    ...site,
    options,
  };

  const connected = yield* connectSite(hiding, "terminal");

  return {
    site,
    ...connected,
    seen,
  };
});

/** Require a refused change whose diff reached the reviewer after every reply was hidden. */
function expectReviewAfterHiding(
  outcome: Integrated | Rejected,
  hidden: number,
  reviewed: readonly Change[],
) {
  expect(outcome._tag).toBe("Rejected");

  expect(hidden).toBe(HIDDEN_REPLIES);

  expect(reviewed).toMatchObject([
    {
      diff: expect.stringContaining("+approved"),
    },
  ]);
}

/** Refuse the shown change without a finding. */
function refuseChange({ digest }: Change) {
  return {
    digest,
    decision: "reject" as const,
    findings: [],
  };
}

/** Hide the session of the guided run for a moment and require that its change reaches review. */
const brieflyHiddenSessionOfRun = Effect.fn(function* () {
  const world = yield* openWithHiddenSessions(HIDDEN_REPLIES);

  // A refusal ends the route right after the review, which is far enough.
  world.answerReview(refuseChange);

  const observed = observeSteps(world.steps);

  const outcome = yield* acceptRoute(world.installation, observed.steps);

  expectReviewAfterHiding(outcome, world.seen.hidden, observed.reviewed);
});

/** Require the accepted findings of a study after every reply was hidden. */
function expectFindingsAfterHiding({ artifact }: Studied, hidden: number) {
  expect(hidden).toBe(HIDDEN_REPLIES);

  expect(artifact._tag).toBe("research");

  expect(artifact.result.artifact.findings).toHaveLength(2);
}

/** Hide the session of the study for a moment and require its accepted findings. */
const brieflyHiddenSessionOfStudy = Effect.fn(function* () {
  const world = yield* openWithHiddenSessions(HIDDEN_REPLIES);

  const studied = yield* acceptStudy(world.installation);

  expectFindingsAfterHiding(studied, world.seen.hidden);
});

/** Require a blocked study after exactly the repetitions of the program and with one prompt. */
function expectBlockedStudy(blocked: unknown, { hidden, prompts }: Seen) {
  expect(blocked).toMatchObject({
    _tag: "HarnessBlocked",
    reason: "Uncertain",
  });

  // Every observation reads the list once.
  expect(hidden).toBe(UNKNOWN_RETRIES + FIRST_OBSERVATION);

  expect(prompts).toBe(1);
}

/** Never name the working session of the study. */
const alwaysHiddenSessionOfStudy = Effect.fn(function* () {
  const world = yield* openWithHiddenSessions(Number.POSITIVE_INFINITY);

  const blocked = yield* Effect.flip(acceptStudy(world.installation));

  expectBlockedStudy(blocked, world.seen);
});

postgresSuite("Final study acceptance", (fixture) => {
  const run = scenarioRunner(fixture);

  test(
    "a study cites every declared source without changing the project",
    ({ signal }) => run(standaloneStudy(fixture), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study stores findings of exactly 2,500 characters",
    ({ signal }) => run(fullStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(refusedAnswers)(
    "a study refuses $name",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ answer, storedFindings }, { signal }) => run(refusedStudy(answer, storedFindings), signal),
  );

  test(
    "a study refuses findings that the storing tool cannot take",
    ({ signal }) => run(unstorableStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study stops if the project changes",
    ({ signal }) => run(studyOfChangedProject(editFile), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(projectChanges)(
    "a study stops after $name in the project",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ change }, { signal }) => run(studyOfChangedProject(change), signal),
  );

  test.for(settingsChanges)(
    "a study stops after $name without running it",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    (change, { signal }) => run(changedSettingsStudy(change), signal),
  );

  test.for(misconfiguredStudies)(
    "a study of $name stops before it begins",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ studyOf }, { signal }) => run(misconfiguredStudy(studyOf), signal),
  );

  test(
    "a second study in the same directory stops before it begins",
    ({ signal }) => run(secondStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study whose agent ends without success stores no findings",
    ({ signal }) => run(failedStudyAgent(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study reports the changed project although its harness failed too",
    ({ signal }) => run(changedAndFailedStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study reports the changed project although its agent ended without success",
    ({ signal }) => run(changedAndEndedStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study that loses a source while its findings are stored is not accepted",
    ({ signal }) => run(lostSource(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study repeats an observation that does not name its working session",
    ({ signal }) => run(brieflyHiddenSessionOfStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a study whose agent stays unknown is blocked without a second prompt",
    ({ signal }) => run(alwaysHiddenSessionOfStudy(), signal),
    ROUTE_TIMEOUT_MS,
  );
});

postgresSuite("Observation of a working session", (fixture) => {
  const run = scenarioRunner(fixture);

  test(
    "a route repeats an observation that does not name its working session",
    ({ signal }) => run(brieflyHiddenSessionOfRun(), signal),
    ROUTE_TIMEOUT_MS,
  );
});
