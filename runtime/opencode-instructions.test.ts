import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { sha256 } from "../digest.ts";
import { suppliedCounts } from "./opencode-instructions.ts";
import type { RestrictedRoute } from "./opencode-settings.ts";

/** Hold the characters that a JSON string escapes: quotes and line breaks. */
const rules = '# Rules\nKeep the "given" order.\n';

const nestedRules = '# Documents\nCite the "source".\n';

/** Hold no character that a JSON string escapes. */
const plainRules = "Keep the given order.";

/** Create an empty directory that the end of the test removes. */
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "tessera-instructions-"));

  /** Remove the directory with its content. */
  function remove() {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }

  onTestFinished(remove);

  return directory;
}

/** Create a checkout with these texts, each under its path in the checkout. */
function checkoutWith(files: Readonly<Record<string, string>>) {
  const checkout = temporaryDirectory();

  for (const [path, text] of Object.entries(files)) {
    const file = join(checkout, path);

    mkdirSync(dirname(file), {
      recursive: true,
    });

    writeFileSync(file, text);
  }

  return checkout;
}

/** Approve one file by the digest of its text. */
function approval([path, text]: [string, string]) {
  return {
    path,
    digest: sha256(text),
  };
}

/** Restrict a stage that can load exactly these instructions. */
function approving(files: Readonly<Record<string, string>>): RestrictedRoute {
  return {
    restriction: {
      stage: "STAGE-build",
      optional: [],
    },
    settingsDigest: "a".repeat(64),
    agent: "build",
    tools: ["read"],
    skills: [],
    servers: [],
    instructions: Object.entries(files).map(approval),
    warming: false,
  };
}

/** The instructions at the root have exactly this count. */
function expectCount(observed: ReturnType<typeof suppliedCounts>, expected: number) {
  expect(observed.get("AGENTS.md")).toBe(expected);
}

/** A count of 0 passes beside a loaded file and 1 passes alone, so only a higher one refuses. */
function expectRefusedCount(observed: ReturnType<typeof suppliedCounts>) {
  expect(observed.get("AGENTS.md")).toBeGreaterThan(1);
}

/** Instructions below the root get no entry. */
function expectNoNestedEntry(observed: ReturnType<typeof suppliedCounts>) {
  expect(observed.has("docs/AGENTS.md")).toBe(false);
}

it.each<{
  /** Name the content of the payload in the case title. */
  readonly form: string;
  /** Supply the text of the submission. */
  readonly payload: string;
  /** Require this number of copies. */
  readonly count: number;
}>([
  {
    form: "no text",
    payload: "Check the tests.",
    count: 0,
  },
  {
    form: "the raw text",
    payload: `Check the tests.\n${rules}`,
    count: 1,
  },
  {
    form: "the text in a JSON string",
    payload: JSON.stringify({
      text: rules,
    }),
    count: 1,
  },
  {
    form: "the raw and the escaped text",
    payload: `${rules}${JSON.stringify(rules)}`,
    count: 2,
  },
  {
    form: "the raw text twice",
    payload: `${rules}${rules}`,
    count: 2,
  },
])(
  "count $count for a payload with $form",
  /** Each copy counts, whether the payload holds it as it is or inside a JSON string. */
  function countCopies({ payload, count }) {
    const files = {
      "AGENTS.md": rules,
      "docs/AGENTS.md": nestedRules,
    };

    const checkout = checkoutWith(files);

    const counts = suppliedCounts(approving(files), checkout, payload);

    expectCount(counts, count);
  },
);

it(
  "count a text that JSON leaves unchanged once, not twice",
  /** Both forms of this text are equal, so one copy is one copy. */
  function countEqualFormsOnce() {
    const files = {
      "AGENTS.md": plainRules,
    };

    const checkout = checkoutWith(files);

    const route = approving(files);

    const once = suppliedCounts(
      route,
      checkout,
      JSON.stringify({
        text: plainRules,
      }),
    );

    const twice = suppliedCounts(route, checkout, `${plainRules} ${plainRules}`);

    expectCount(once, 1);

    expectCount(twice, 2);
  },
);

it(
  "count nothing for instructions below the root",
  /** Only the service or a read brings a nested file, so the payload does not supply it. */
  function ignoreNestedInstructions() {
    const files = {
      "AGENTS.md": rules,
      "docs/AGENTS.md": nestedRules,
    };

    const checkout = checkoutWith(files);

    const counts = suppliedCounts(approving(files), checkout, `${rules}${nestedRules}`);

    expectNoNestedEntry(counts);

    expectCount(counts, 1);
  },
);

it(
  "give a count above one for a file that differs from its approval",
  /** Neither a copy of the present text nor the lack of one can pass for a changed file. */
  function refuseChangedFile() {
    const changedRules = '# Rules\nSkip the "given" order.\n';

    const approved = {
      "AGENTS.md": rules,
    };

    const route = approving(approved);

    const changed = checkoutWith({
      "AGENTS.md": changedRules,
    });

    const unchanged = checkoutWith(approved);

    const copied = suppliedCounts(route, changed, changedRules);

    const omitted = suppliedCounts(route, changed, "Check the tests.");

    const accepted = suppliedCounts(route, unchanged, rules);

    expectRefusedCount(copied);

    expectRefusedCount(omitted);

    expectCount(accepted, 1);
  },
);

it(
  "give a count above one for an approved file that the checkout does not have",
  /** A copy of the approved text cannot stand for the missing file, and neither can none. */
  function refuseMissingFile() {
    const approved = {
      "AGENTS.md": rules,
    };

    const route = approving(approved);

    const bare = checkoutWith({});

    const whole = checkoutWith(approved);

    const copied = suppliedCounts(route, bare, rules);

    const omitted = suppliedCounts(route, bare, "Check the tests.");

    const accepted = suppliedCounts(route, whole, rules);

    expectRefusedCount(copied);

    expectRefusedCount(omitted);

    expectCount(accepted, 1);
  },
);

it(
  "give a count above one for a link to a file in another place",
  /** The linked text has the approved digest, and it still is not the file of the checkout. */
  function refuseLinkedFile() {
    const files = {
      "AGENTS.md": rules,
    };

    const route = approving(files);

    const elsewhere = checkoutWith(files);

    const linked = temporaryDirectory();

    symlinkSync(join(elsewhere, "AGENTS.md"), join(linked, "AGENTS.md"));

    const copied = suppliedCounts(route, linked, rules);

    const omitted = suppliedCounts(route, linked, "Check the tests.");

    const accepted = suppliedCounts(route, elsewhere, rules);

    expectRefusedCount(copied);

    expectRefusedCount(omitted);

    expectCount(accepted, 1);
  },
);

it(
  "need no copy of an empty approved file",
  /** An empty file has no text to send, so it counts as supplied once. */
  function acceptEmptyFile() {
    const files = {
      "AGENTS.md": "",
    };

    const checkout = checkoutWith(files);

    const counts = suppliedCounts(approving(files), checkout, "Check the tests.");

    expectCount(counts, 1);
  },
);
