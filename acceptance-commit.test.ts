/**
 * What stops the route between the checkpoint, its commit, the source branch and the repeated check.
 * A case takes the right to advance away at one of these moments, or changes the policy or the
 * checkout of the run inside the question about that right, and requires the exact stop and no effect
 * after it. One table compares the entry that the route expects of a file with the entry of Git.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { acceptRoute, type Installation, RouteStopped, type Step } from "./acceptance.ts";
import {
  editTrackedFile,
  expectNoSourceBranch,
  expectNothingDelivered,
  expectStopped,
  writeAttributes,
} from "./acceptance-checks-fixture.ts";
import { treeEntryOf } from "./acceptance-evidence.ts";
import { layout, openAcceptance, type Site } from "./acceptance-fixture.ts";
import {
  artifactsOf,
  observeChecks,
  observeSteps,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { isolatedCheckout, trackedContent } from "./acceptance-site.ts";
import type { GuidedHost } from "./guided.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { fixtureGit } from "./workspace/git-fixture.ts";

/** Name a tracked file that the change of the agent does not touch. */
const OTHER_TRACKED = `${layout.specification}/change.md`;

/** Supply what the first commit holds in `OTHER_TRACKED`, see `prepareProject`. */
const OTHER_CONTENT = "The fixture is approved.\n";

/** Write this into a file whose change Git is told not to show. */
const HIDDEN_CONTENT = "hidden from Git\n";

/** Name the file that a case adds to the checkout. */
const ADDED_FILE = "added.txt";

/** Require that nobody reviewed or approved the change and that nothing was delivered. */
function expectNeverJudged({ reviewed, asked }: ReturnType<typeof observeSteps>, site: Site) {
  expect(reviewed).toEqual([]);

  expect(asked).toEqual([]);

  expectNothingDelivered(site);
}

/** Require that the checkout of the run still stands at the first commit and that no branch is new. */
function expectNothingCommitted({ git, base }: Site) {
  expect(git("-C", isolatedCheckout({ git }), "rev-parse", "HEAD")).toBe(base);

  expectNoSourceBranch({ git });
}

/** Require one commit on the base in the checkout, which no branch holds. */
function expectUnnamedCommit({ git, base }: Site) {
  const head = git("-C", isolatedCheckout({ git }), "rev-parse", "HEAD");

  expect(git("rev-parse", `${head}^`)).toBe(base);

  expect(git("for-each-ref", "--contains", head)).toBe("");
}

/** Require that the source branch names the commit of the checkout. */
function expectNamedCommit({ git }: Site) {
  const head = git("-C", isolatedCheckout({ git }), "rev-parse", "HEAD");

  expect(git("rev-parse", layout.source)).toBe(head);
}

/** Withdraw the right before the commit. */
const withoutRightToCommit = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  world.withdrawAdvance("commit");

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectStopped(stopped, "commit", "NotAccepted");

  expectNothingCommitted(world.site);

  expectNeverJudged(observed, world.site);
});

/** Require that the route stored nothing of the stage that follows the commit. */
const expectNoRequirements = Effect.fn(function* () {
  expect(yield* artifactsOf("requirements")).toEqual([]);
});

/** Withdraw the right between the commit and the source branch. */
const withoutRightToName = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  world.withdrawAdvance("source");

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectStopped(stopped, "commit", "NotAccepted");

  expectUnnamedCommit(world.site);

  yield* expectNoRequirements();

  expectNeverJudged(observed, world.site);
});

/** Require the stored requirements and no second call of the check. */
const expectNoRepeatedCheck = Effect.fn(function* (judged: readonly unknown[]) {
  // This shows that the query of `expectNoRequirements` can find the requirements.
  expect(yield* artifactsOf("requirements")).toHaveLength(1);

  expect(judged).toHaveLength(1);
});

/** Withdraw the right between the source branch and the repeated check. */
const withoutRightToRepeat = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const checked = observeChecks(world.installation);

  const observed = observeSteps(world.steps);

  world.withdrawAdvance("recheck");

  const stopped = yield* Effect.flip(acceptRoute(checked.installation, observed.steps));

  expectStopped(stopped, "testing", "NotAccepted");

  expectNamedCommit(world.site);

  yield* expectNoRepeatedCheck(checked.judged);

  expectNeverJudged(observed, world.site);
});

/** Tell from Git whether the question that the route asks now is the chosen one. */
type IsMoment = (site: Site, checkout: string) => boolean;

/** Recognize the question that precedes `git commit`, which finds the first commit still there. */
const beforeCommit: IsMoment = ({ git, base }, checkout) => {
  return git("-C", checkout, "rev-parse", "HEAD") === base;
};

/** Recognize the question that precedes the source branch, which finds the commit without it. */
const beforeSourceBranch: IsMoment = ({ git, base }, checkout) => {
  const isCommitted = git("-C", checkout, "rev-parse", "HEAD") !== base;

  return isCommitted && git("branch", "--list", layout.source) === "";
};

/** Recognize the question that precedes the repeated check, which finds the source branch. */
const beforeRepeatedCheck: IsMoment = ({ git }) => {
  return git("branch", "--list", layout.source) !== "";
};

/** Change something in the checkout of the run, or in what Git shows of it. */
type Interference = (checkout: string, site: Site) => void;

/**
 * Act once, inside a question about the right to advance. The program asks it directly before the
 * commit, before the source branch and before the repeated check. A guided step does not call
 * `allow` between a passed check and the stored end, so the first such question after a passed check
 * belongs to the program.
 * @param world Installation whose check and access policy are wrapped.
 * @param isDue Tell from the checkout of the passed check whether this question is the one.
 * @param edit Interfere before the host answers.
 * @returns The installation, and the function `reached`, which names the checkout of that question or
 * `undefined` if it never came.
 */
function interferingAtAdvanceCheck(
  { installation, site }: Pick<World, "installation" | "site">,
  isDue: IsMoment,
  edit: Interference,
) {
  const { guided } = installation;

  let checked: string | undefined;
  let reached: string | undefined;

  /** Run the check and remember its checkout. */
  const check: GuidedHost["test"] = async (...question) => {
    const observations = await guided.test(...question);

    checked = question[0].directory;

    return observations;
  };

  /** Tell whether this question about this checkout is the first one at the chosen moment. */
  function isMoment(action: string, checkout: string): boolean {
    const isOpen = action === "advance" && reached === undefined;

    return isOpen && isDue(site, checkout);
  }

  /** Take the checkout if this question is the moment. Before the first check there is none. */
  function dueCheckout(action: string): string | undefined {
    const isNow = checked !== undefined && isMoment(action, checked);

    return isNow ? checked : undefined;
  }

  /** Interfere when the moment has come, then answer like the host. */
  function allow(...question: Parameters<GuidedHost["allow"]>) {
    const [, action] = question;

    const checkout = dueCheckout(action);

    if (checkout !== undefined) {
      reached = checkout;

      edit(checkout, site);
    }

    return guided.allow(...question);
  }

  const interfering: Installation = {
    ...installation,
    guided: {
      ...guided,
      test: check,
      allow,
    },
  };

  return {
    installation: interfering,

    /** Name the checkout of the question that was reached. */
    reached: () => reached,
  };
}

/** Let the policy of the host lose every capability when the returned function is called. */
function withRevocablePolicy(installation: Installation) {
  const { guided } = installation;

  let isRevoked = false;

  /** Keep the terms of the host without any capability. */
  function withoutAny(current: ReturnType<GuidedHost["policy"]>) {
    return {
      ...current,
      capabilities: [],
    };
  }

  /** Keep the terms of the host, without a capability after the revocation. */
  function policy() {
    const current = guided.policy();

    return isRevoked ? withoutAny(current) : current;
  }

  /** Take every capability away from now on. */
  function revoke() {
    isRevoked = true;
  }

  return {
    installation: {
      ...installation,
      guided: {
        ...guided,
        policy,
      },
    },
    revoke,
  };
}

/** Describe one question at which the policy of the host becomes narrower. */
type Narrowing = {
  /** Complete the title of the case. */
  readonly name: string;

  /** Recognize the question. */
  readonly moment: IsMoment;

  /** Name the step that stops. */
  readonly at: Step;

  /** Require what the route left in the project. */
  readonly expectLeft: (site: Site) => void;

  /** Count the stored requirements, which the first stage after the commit leaves. */
  readonly requirements: number;
};

/** List the three questions of the program about the right to advance. */
const narrowings: readonly Narrowing[] = [
  {
    name: "commits nothing",
    moment: beforeCommit,
    at: "commit",
    expectLeft: expectNothingCommitted,
    requirements: 0,
  },
  {
    name: "before its source branch names the commit with no branch",
    moment: beforeSourceBranch,
    at: "commit",
    expectLeft: expectUnnamedCommit,
    requirements: 0,
  },
  {
    name: "before its repeated check does not repeat the check",
    moment: beforeRepeatedCheck,
    at: "testing",
    expectLeft: expectNamedCommit,
    requirements: 1,
  },
];

/** Require that the question was reached, and the stop with one check and these requirements. */
const expectNarrowedStop = Effect.fn(function* (
  stopped: unknown,
  { at, requirements }: Narrowing,
  reached: string | undefined,
  judged: readonly unknown[],
) {
  expect(reached).toBeDefined();

  expectStopped(stopped, at, "NotAccepted");

  expect(judged).toHaveLength(1);

  expect(yield* artifactsOf("requirements")).toHaveLength(requirements);
});

/** Take the capabilities of the run away at one question, while `allow` still grants the step. */
const withoutCapabilities = Effect.fn(function* (narrowing: Narrowing) {
  const { site, steps, installation } = yield* openAcceptance("terminal");

  const checked = observeChecks(installation);

  const revocable = withRevocablePolicy(checked.installation);

  const revoking = interferingAtAdvanceCheck(
    {
      installation: revocable.installation,
      site,
    },
    narrowing.moment,
    revocable.revoke,
  );

  const observed = observeSteps(steps);

  const stopped = yield* Effect.flip(acceptRoute(revoking.installation, observed.steps));

  yield* expectNarrowedStop(stopped, narrowing, revoking.reached(), checked.judged);

  narrowing.expectLeft(site);

  expectNeverJudged(observed, site);
});

/** Create the source branch at the first commit, as someone else who works in the project can. */
function takeSourceBranch(_checkout: string, { git, base }: Site) {
  git("branch", layout.source, base);
}

/** Require a failure of Git that is no stop of the route, and the source branch left as it was. */
function expectForeignBranchKept(
  stopped: unknown,
  reached: string | undefined,
  { git, base }: Site,
) {
  expect(reached).toBeDefined();

  expect(stopped).not.toBeInstanceOf(RouteStopped);

  expect(git("rev-parse", layout.source)).toBe(base);
}

/** Let the source branch appear directly before the program creates it. */
const sourceBranchAppears = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const interfering = interferingAtAdvanceCheck(world, beforeSourceBranch, takeSourceBranch);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(interfering.installation, observed.steps));

  expectForeignBranchKept(stopped, interfering.reached(), world.site);

  expectNeverJudged(observed, world.site);
});

/** Require that the moment was reached and that the changed work stopped the commit. */
function expectChangedWork(stopped: unknown, reached: string | undefined) {
  expect(reached).toBeDefined();

  expectStopped(stopped, "commit", "WorkChanged");
}

/** Require a commit on the base that holds the foreign edit of the tracked file. */
function expectEditCommitted({ git, base }: Site) {
  const checkout = isolatedCheckout({ git });

  expect(git("-C", checkout, "rev-parse", "HEAD^")).toBe(base);

  expect(git("-C", checkout, "show", `HEAD:${layout.tracked}`)).toBe(trackedContent.edited);
}

/** Edit the checkout after the last comparison before `git commit`. */
const editedBeforeGitCommit = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const interfering = interferingAtAdvanceCheck(world, beforeCommit, editTrackedFile);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(interfering.installation, observed.steps));

  expectChangedWork(stopped, interfering.reached());

  // The commit stays in the leased checkout.
  expectEditCommitted(world.site);

  expectNoSourceBranch(world.site);

  expectNeverJudged(observed, world.site);
});

/** Require the checked content on the source branch, and this content in the checkout. */
function expectLeftBehindSource({ git }: Site, file: string, content: string) {
  expect(git("show", `${layout.source}:${layout.tracked}`)).toBe(trackedContent.approved);

  expect(readFileSync(join(isolatedCheckout({ git }), file), "utf8")).toBe(content);
}

/** Edit the checkout after the commit, before the checkpoint of the delivery is taken. */
const editedAfterCommit = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const interfering = interferingAtAdvanceCheck(world, beforeSourceBranch, editTrackedFile);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(interfering.installation, observed.steps));

  expectChangedWork(stopped, interfering.reached());

  expectLeftBehindSource(world.site, layout.tracked, trackedContent.edited);

  expectNeverJudged(observed, world.site);
});

/** Add a file that Git does not track. */
function addFile(checkout: string) {
  writeFileSync(join(checkout, ADDED_FILE), trackedContent.edited);
}

/** Add a file after the commit, which the checkpoint of the delivery does not take. */
const fileAddedAfterCommit = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const interfering = interferingAtAdvanceCheck(world, beforeSourceBranch, addFile);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(interfering.installation, observed.steps));

  expectChangedWork(stopped, interfering.reached());

  expectLeftBehindSource(world.site, ADDED_FILE, trackedContent.edited);

  expectNeverJudged(observed, world.site);
});

/** Commit nothing, as someone else who works in the checkout can. */
function commitForeign(checkout: string, { git }: Site) {
  const author = ["-c", "user.name=Someone", "-c", "user.email=someone@example.invalid"];

  git("-C", checkout, ...author, "commit", "--quiet", "--allow-empty", "-m", "foreign");
}

/** Require the commit of the program on the foreign one, with exactly the checked content. */
function expectCommitOnForeign({ git, base }: Site) {
  const checkout = isolatedCheckout({ git });

  expect(git("-C", checkout, "rev-parse", "HEAD~2")).toBe(base);

  expect(git("-C", checkout, "show", `HEAD:${layout.tracked}`)).toBe(trackedContent.approved);
}

/** Put a foreign commit between the base and the commit of the program. */
const foreignCommitBeforeCommit = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const interfering = interferingAtAdvanceCheck(world, beforeCommit, commitForeign);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(interfering.installation, observed.steps));

  expectChangedWork(stopped, interfering.reached());

  expectCommitOnForeign(world.site);

  expectNoSourceBranch(world.site);

  expectNeverJudged(observed, world.site);
});

/** Describe one way to change the bytes of a tracked file without Git showing it. */
type HiddenChange = {
  /** Complete the title of the case. */
  readonly name: string;

  /** Change `OTHER_TRACKED` in the checkout of the run. */
  readonly hide: Interference;

  /** Supply the bytes that the file holds afterwards, or `null` if it is gone. */
  readonly left: string | null;
};

/** Set one flag of the index for the other tracked file, so that Git no longer looks at it. */
function flagOther(flag: string, checkout: string, { git }: Site) {
  git("-C", checkout, "update-index", flag, OTHER_TRACKED);
}

/** Mark the other tracked file with one flag of the index, then give it other content. */
function overwriteFlagged(flag: string): Interference {
  /** Set the flag first, so that no later command of Git looks at the file. */
  function overwrite(checkout: string, site: Site) {
    flagOther(flag, checkout, site);

    writeFileSync(join(checkout, OTHER_TRACKED), HIDDEN_CONTENT);
  }

  return overwrite;
}

/** Tell Git to skip the other tracked file in the worktree, then delete it. */
function deleteSkipped(checkout: string, site: Site) {
  flagOther("--skip-worktree", checkout, site);

  rmSync(join(checkout, OTHER_TRACKED));
}

/** Supply the content of `OTHER_TRACKED` with CRLF line endings. */
const withCrlf = OTHER_CONTENT.replace("\n", "\r\n");

/** Let Git read every text file with normalized line endings, then end the lines with CRLF. */
function endLinesWithCrlf(checkout: string, site: Site) {
  writeAttributes(site, "* text=auto\n");

  writeFileSync(join(checkout, OTHER_TRACKED), withCrlf);
}

/** List the changes of bytes that Git does not show. */
const hiddenChanges: readonly HiddenChange[] = [
  {
    name: "the flag assume-unchanged",
    hide: overwriteFlagged("--assume-unchanged"),
    left: HIDDEN_CONTENT,
  },
  {
    name: "the flag skip-worktree",
    hide: overwriteFlagged("--skip-worktree"),
    left: HIDDEN_CONTENT,
  },
  {
    name: "the flag skip-worktree over a deleted file",
    hide: deleteSkipped,
    left: null,
  },
  {
    name: "normalized line endings",
    hide: endLinesWithCrlf,
    left: withCrlf,
  },
];

/** Read a file as text, or `null` if there is none. */
function contentOf(file: string) {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** Require that the checkout holds other bytes of the file than the source branch. */
function expectHiddenBytes({ git }: Site, left: string | null) {
  const checkout = isolatedCheckout({ git });

  expect(contentOf(join(checkout, OTHER_TRACKED))).toBe(left);

  // The helper `git` trims the output, so the line break of the committed file is missing here.
  expect(git("show", `${layout.source}:${OTHER_TRACKED}`)).toBe(OTHER_CONTENT.trimEnd());
}

/**
 * Change bytes that no command of Git shows before the commit. Only the comparison of the raw bytes
 * can tell, and it follows the source branch, which therefore names the commit already.
 */
const hiddenBytes = Effect.fn(function* ({ hide, left }: HiddenChange) {
  const world = yield* openAcceptance("terminal");

  const interfering = interferingAtAdvanceCheck(world, beforeCommit, hide);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(interfering.installation, observed.steps));

  expectChangedWork(stopped, interfering.reached());

  expectHiddenBytes(world.site, left);

  expectNeverJudged(observed, world.site);
});

/** Name the file of the small repository. */
const RAW_FILE = "raw.bin";

/** Supply bytes that a conversion of line endings or of text would change. */
const RAW_BYTES = Buffer.from("first\r\nsecond\n\0\u00ff");

/** Describe one form of a committed file. */
type RawForm = {
  /** Name the mode that Git lists. */
  readonly mode: "100644" | "100755";

  /** Name the object format of the repository. */
  readonly format: "sha1" | "sha256";

  /** Count the digits of an object ID in this format. */
  readonly idLength: number;

  /** Give the flag of the index that sets the mode. */
  readonly chmod: "-x" | "+x";
};

/** List both modes of a regular file in both object formats. */
const rawForms: readonly RawForm[] = [
  {
    mode: "100644",
    format: "sha1",
    idLength: 40,
    chmod: "-x",
  },
  {
    mode: "100755",
    format: "sha1",
    idLength: 40,
    chmod: "+x",
  },
  {
    mode: "100644",
    format: "sha256",
    idLength: 64,
    chmod: "-x",
  },
  {
    mode: "100755",
    format: "sha256",
    idLength: 64,
    chmod: "+x",
  },
];

/** Commit the file in a repository of this format and return what Git lists for the commit. */
function listCommitted(directory: string, { format, chmod }: RawForm) {
  /** Run Git in the small repository. */
  function git(...args: string[]) {
    return fixtureGit(directory, directory, ...args);
  }

  git("init", "--quiet", `--object-format=${format}`);

  writeFileSync(join(directory, RAW_FILE), RAW_BYTES);

  git("add", RAW_FILE);

  git("update-index", `--chmod=${chmod}`, RAW_FILE);

  const author = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];

  git(...author, "commit", "--quiet", "--message", "raw");

  return git("ls-tree", "-r", "-z", "HEAD");
}

/** Require that Git lists the file in this mode, and exactly as this entry. */
function expectListedEntry(listing: string, entry: string, { mode, idLength }: RawForm) {
  const [listedMode, , id] = listing.split(/\s/u);

  // These two show that the repository has the mode and the format of the row.
  expect(listedMode).toBe(mode);

  expect(id).toHaveLength(idLength);

  expect(`${entry}\0`).toBe(listing);
}

/** Compare the entry that the route expects of the raw bytes with the entry of Git. */
function judgeRawEntry(form: RawForm) {
  const directory = mkdtempSync(join(tmpdir(), "tessera-entry-"));

  const content = {
    bytes: RAW_BYTES,
    executable: form.mode === "100755",
  };

  try {
    const listing = listCommitted(directory, form);

    expectListedEntry(listing, treeEntryOf(RAW_FILE, content, form.idLength), form);
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

describe("Raw entries of a commit", () => {
  test.each(rawForms)("a file of mode $mode in $format is listed as Git lists it", judgeRawEntry);
});

postgresSuite("Commit of the final route", (fixture) => {
  const run = scenarioRunner(fixture);

  test(
    "a run without the right to advance commits nothing",
    ({ signal }) => run(withoutRightToCommit(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(narrowings)(
    "a run whose policy lost its capabilities $name",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    (narrowing, { signal }) => run(withoutCapabilities(narrowing), signal),
  );

  test(
    "a source branch that appears during the run is not moved",
    ({ signal }) => run(sourceBranchAppears(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a run that loses the right after its commit names it with no branch",
    ({ signal }) => run(withoutRightToName(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a run that loses the right after its source branch does not repeat the check",
    ({ signal }) => run(withoutRightToRepeat(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "an edit directly before the commit stops the route without a source branch",
    ({ signal }) => run(editedBeforeGitCommit(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "an edit after the commit stops the route before any delivery",
    ({ signal }) => run(editedAfterCommit(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a file added after the commit stops the route as changed work",
    ({ signal }) => run(fileAddedAfterCommit(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a foreign commit before the commit of the program stops the route without a source branch",
    ({ signal }) => run(foreignCommitBeforeCommit(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(hiddenChanges)(
    "bytes that Git hides with $name stop the route",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    (change, { signal }) => run(hiddenBytes(change), signal),
  );
});
