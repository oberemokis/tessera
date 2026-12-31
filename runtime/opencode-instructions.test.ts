import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { suppliedCounts } from "./opencode-instructions.ts";
import { approving, checkoutWith } from "./route-fixture.ts";

/** Hold the characters that a JSON string escapes: quotes and line breaks. */
const rules = '# Rules\nKeep the "given" order.\n';

const nestedRules = '# Documents\nCite the "source".\n';

/** Hold no character that a JSON string escapes. */
const plainRules = "Keep the given order.";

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
  {
    form: "the escaped text twice",
    payload: JSON.stringify([rules, rules]),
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

/** Hold the approved rules with another order, under the same quotes and line breaks. */
const changedRules = '# Rules\nSkip the "given" order.\n';

/** Create a checkout whose instructions at the root have another text. */
function changedCheckout() {
  return checkoutWith({
    "AGENTS.md": changedRules,
  });
}

/** Create a checkout without instructions. */
function bareCheckout() {
  return checkoutWith({});
}

/** Create a checkout whose instructions are a link to a file elsewhere with the approved text. */
function linkedCheckout() {
  const elsewhere = checkoutWith({
    "AGENTS.md": rules,
  });

  const linked = checkoutWith({});

  symlinkSync(join(elsewhere, "AGENTS.md"), join(linked, "AGENTS.md"));

  return linked;
}

/** Create a checkout whose instructions are a link to its own file with the approved text. */
function inwardLinkedCheckout() {
  const linked = checkoutWith({
    "rules.md": rules,
  });

  symlinkSync(join(linked, "rules.md"), join(linked, "AGENTS.md"));

  return linked;
}

it.each([
  {
    problem: "a file that differs from its approval",
    createRefused: changedCheckout,
    copy: changedRules,
  },
  {
    problem: "an approved file that the checkout does not have",
    createRefused: bareCheckout,
    copy: rules,
  },
  {
    problem: "a link to a file in another place",
    createRefused: linkedCheckout,
    copy: rules,
  },
  {
    problem: "a link to another file of the same checkout",
    createRefused: inwardLinkedCheckout,
    copy: rules,
  },
])(
  "give a count above one for $problem",
  /** Neither a copy of the text nor the lack of one can pass for the approved file. */
  function refuseOtherFile({ createRefused, copy }) {
    const approved = {
      "AGENTS.md": rules,
    };

    const route = approving(approved);

    const other = createRefused();

    const whole = checkoutWith(approved);

    const copied = suppliedCounts(route, other, copy);

    const omitted = suppliedCounts(route, other, "Check the tests.");

    const accepted = suppliedCounts(route, whole, rules);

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
