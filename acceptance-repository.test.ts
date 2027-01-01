/**
 * Settings of the project that Git would follow: hooks, diff tools, an identity, a signing program and
 * the form of a diff. Each case first shows that the setting works in the project, then requires that
 * the route delivers without it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { acceptRoute, type Change } from "./acceptance.ts";
import { writeAttributes } from "./acceptance-checks-fixture.ts";
import { layout, openAcceptance, type Site } from "./acceptance-fixture.ts";
import {
  observeSteps,
  requireIntegrated,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
} from "./acceptance-scenario-fixture.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

/** List the hooks that this case configures and that a commit runs, in their order. */
const commitHooks = ["pre-commit", "commit-msg", "post-commit"];

/** Name the branch of the checkout in which a case shows that a setting of the project works. */
const PROOF_BRANCH = "setting-proof";

/** Name the identity that the repository configures for itself. */
const REPOSITORY_NAME = "Somebody Else";
const REPOSITORY_EMAIL = "somebody@example.invalid";

/** Name the files outside the checkout in which the hooks and diff tools note their runs. */
function markersOf({ directory }: Site) {
  const outside = dirname(directory);

  return {
    hooks: join(outside, "hook-marker"),
    refs: join(outside, "ref-marker"),
    externalDiff: join(outside, "external-diff-marker"),
    textconv: join(outside, "textconv-marker"),
  };
}

/** Receive the files of all notes. */
type Markers = ReturnType<typeof markersOf>;

/**
 * Write a shell script that Git can run.
 * @param path File to create.
 * @param body Commands of the script.
 */
function writeScript(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, {
    mode: 0o755,
  });
}

/** Give the project hooks that note each of their runs, and each changed ref. */
function configureHooks({ directory }: Site, markers: Markers) {
  const hooks = join(directory, ".git", "hooks");

  mkdirSync(hooks, {
    recursive: true,
  });

  for (const hook of commitHooks) {
    writeScript(join(hooks, hook), `echo ${hook} >> '${markers.hooks}'`);
  }

  const noteRefs = `while read -r old new ref; do echo "$ref" >> '${markers.refs}'; done`;

  writeScript(join(hooks, "reference-transaction"), noteRefs);
}

/** Give the tracked file an external diff and a textconv filter that note each of their runs. */
function configureDiffTools(site: Site, markers: Markers) {
  const externalDiff = join(dirname(site.directory), "external-diff");

  const textconv = join(dirname(site.directory), "textconv");

  writeScript(externalDiff, `echo ran >> '${markers.externalDiff}'`);

  writeScript(textconv, `echo ran >> '${markers.textconv}'\ncat "$1"`);

  writeAttributes(site, `${layout.tracked} diff=hostile\n`);

  site.git("config", "diff.hostile.command", `'${externalDiff}'`);

  site.git("config", "diff.hostile.textconv", `'${textconv}'`);
}

/** Give the project an identity, without which Git refuses every commit before it signs. */
function configureIdentity(site: Site) {
  site.git("config", "user.name", REPOSITORY_NAME);

  site.git("config", "user.email", REPOSITORY_EMAIL);
}

/** Give the project hooks, diff tools and an identity of its own. */
function configureRepository(site: Site, markers: Markers) {
  configureHooks(site, markers);

  configureDiffTools(site, markers);

  configureIdentity(site);
}

/** Use a temporary checkout on a branch of its own, then remove both and return what `use` did. */
function inProofCheckout<A>({ directory, git }: Site, use: (checkout: string) => A): A {
  const checkout = join(dirname(directory), PROOF_BRANCH);

  git("worktree", "add", "--quiet", "-b", PROOF_BRANCH, checkout, "main");

  const used = use(checkout);

  git("worktree", "remove", "--force", checkout);

  git("branch", "--quiet", "-D", PROOF_BRANCH);

  return used;
}

/** Commit and compare once, so that every setting of the project runs. Return the commit's author. */
function triggerProjectSettings(site: Site) {
  const { git } = site;

  /** Make a commit, then show a change with and without the external diff. */
  function commitAndCompare(checkout: string) {
    git("-C", checkout, "commit", "--quiet", "--allow-empty", "--message", "proof");

    const author = git("-C", checkout, "log", "-1", "--format=%an <%ae>");

    writeFileSync(join(checkout, layout.tracked), "proof");

    git("-C", checkout, "diff");

    // Git applies the textconv filter only where no external diff runs.
    git("-C", checkout, "diff", "--no-ext-diff");

    return author;
  }

  return inProofCheckout(site, commitAndCompare);
}

/** Require that each hook and diff tool of the project has run and that its identity counted. */
function expectWorkingSettings(markers: Markers, author: string) {
  expect(author).toBe(`${REPOSITORY_NAME} <${REPOSITORY_EMAIL}>`);

  expect(readFileSync(markers.hooks, "utf8")).toBe(`${commitHooks.join("\n")}\n`);

  expect(readFileSync(markers.refs, "utf8")).toContain(`refs/heads/${PROOF_BRANCH}\n`);

  expect(existsSync(markers.externalDiff)).toBe(true);

  expect(existsSync(markers.textconv)).toBe(true);
}

/**
 * Read the lines of a marker.
 * @param marker File in which a script notes its runs.
 * @returns The lines, or none if nothing wrote to the file.
 */
function notedIn(marker: string) {
  return existsSync(marker) ? readFileSync(marker, "utf8").split("\n") : [];
}

/** Require that the route ran no commit hook and no diff tool, and no hook saw its source branch. */
function expectUnusedSettings(markers: Markers) {
  expect(existsSync(markers.hooks)).toBe(false);

  expect(notedIn(markers.refs)).not.toContain(`refs/heads/${layout.source}`);

  expect(existsSync(markers.externalDiff)).toBe(false);

  expect(existsSync(markers.textconv)).toBe(false);
}

/** Require that the delivered commit names the program as its author and committer. */
function expectProgramIdentity({ git }: Site, revision: string) {
  const identities = "--format=%an <%ae>%n%cn <%ce>";

  const program = "Tessera <tessera@example.invalid>";

  expect(git("log", "-1", identities, revision)).toBe(`${program}\n${program}`);
}

/** Forget what the proof noted, so that every later note comes from the route. */
function clearMarkers(markers: Markers) {
  for (const file of Object.values(markers)) {
    rmSync(file);
  }
}

/** Deliver from a project with hooks, diff tools and an identity of its own. */
const hostileRepository = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const markers = markersOf(world.site);

  configureRepository(world.site, markers);

  const author = triggerProjectSettings(world.site);

  expectWorkingSettings(markers, author);

  clearMarkers(markers);

  const outcome = requireIntegrated(yield* acceptRoute(world.installation, world.steps));

  expectUnusedSettings(markers);

  expectProgramIdentity(world.site, outcome.receipt.revision);
});

/** Judge what the route left under one setting of the project. */
type ExpectUnharmed = (reviewed: readonly Change[]) => void;

/** Sign every commit with a program that notes its run and fails. Return the file of the note. */
function configureFailingSigner(site: Site) {
  const program = join(dirname(site.directory), "signing-program");

  const marker = join(dirname(site.directory), "signing-marker");

  writeScript(program, `echo ran >> '${marker}'\nexit 1`);

  configureIdentity(site);

  site.git("config", "commit.gpgsign", "true");

  site.git("config", "gpg.program", program);

  return marker;
}

/** Commit nothing new, only to let Git sign, and take the failure of Git. */
function signedCommitOf({ git }: Site) {
  /** Return what Git threw, or `undefined` if it committed. */
  return function commitSigned(checkout: string): unknown {
    try {
      git("-C", checkout, "commit", "--quiet", "--allow-empty", "--message", "proof");
    } catch (failure) {
      return failure;
    }

    return undefined;
  };
}

/** Require that a plain commit asked the program and failed. */
function expectRefusedCommit(failure: unknown, hasAsked: boolean) {
  expect(failure).toBeDefined();

  expect(hasAsked).toBe(true);
}

/** Judge the route by the note of the signing program. */
function unsignedBy(marker: string): ExpectUnharmed {
  /** Require that the route never asked the program. */
  return function expectUnsigned() {
    expect(existsSync(marker)).toBe(false);
  };
}

/** Sign every commit with a program that fails, and show that a commit of the project needs it. */
function signWithFailingProgram(site: Site): ExpectUnharmed {
  const marker = configureFailingSigner(site);

  const failure = inProofCheckout(site, signedCommitOf(site));

  expectRefusedCommit(failure, existsSync(marker));

  rmSync(marker);

  return unsignedBy(marker);
}

/** Require the reviewer to see both prefixes and the content of the binary file. */
function expectWholeDiff([change]: readonly Change[]) {
  const header = `diff --git a/${layout.tracked} b/${layout.tracked}\n`;

  expect(change?.diff).toContain(header);

  expect(change?.diff).toContain("GIT binary patch\n");
}

/** Drop the prefixes of a diff and treat the tracked file as binary. */
function configureHiddenDiff(site: Site) {
  writeAttributes(site, `${layout.tracked} -diff\n`);

  site.git("config", "diff.noprefix", "true");
}

/** Change the tracked file and show the plain diff of the project. */
function plainDiffOf({ git }: Site) {
  /** Return what `git diff` prints in this checkout. */
  return function showDiff(checkout: string) {
    writeFileSync(join(checkout, layout.tracked), "proof");

    return git("-C", checkout, "diff");
  };
}

/** Require a diff that names no prefix and shows no content. */
function expectHiddenContent(shown: string) {
  expect(shown).toContain(`diff --git ${layout.tracked} ${layout.tracked}\n`);

  expect(shown).toContain("Binary files");
}

/** Hide the change of the tracked file from a plain diff, and show that Git does so. */
function hideBinaryChange(site: Site): ExpectUnharmed {
  configureHiddenDiff(site);

  expectHiddenContent(inProofCheckout(site, plainDiffOf(site)));

  return expectWholeDiff;
}

/** List the settings of a project that would break the commit or the shown diff. */
const breakingSettings = [
  {
    name: "signs every commit with a program that fails",
    prepare: signWithFailingProgram,
  },
  {
    name: "drops diff prefixes and treats the changed file as binary",
    prepare: hideBinaryChange,
  },
];

/** Deliver from a project with one such setting. */
const unharmedDelivery = Effect.fn(function* (prepare: (site: Site) => ExpectUnharmed) {
  const world = yield* openAcceptance("terminal");

  const expectUnharmed = prepare(world.site);

  const observed = observeSteps(world.steps);

  requireIntegrated(yield* acceptRoute(world.installation, observed.steps));

  expectUnharmed(observed.reviewed);
});

postgresSuite("Project settings of the final route", (fixture) => {
  const run = scenarioRunner(fixture);

  test(
    "hooks, diff tools and the identity of the repository do not reach the delivered commit",
    ({ signal }) => run(hostileRepository(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(breakingSettings)(
    "a project that $name still delivers the whole change",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ prepare }, { signal }) => run(unharmedDelivery(prepare), signal),
  );
});
