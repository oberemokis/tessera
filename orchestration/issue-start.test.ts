import { expect, it } from "@effect/vitest";
import {
  judgeIssueStep,
  type IssueStanding,
  type IssueStep,
  type IssueVerdict,
  type OpenItems,
} from "./issue-start.ts";

/** Name every step that relies on a captured issue. */
const steps: IssueStep[] = ["approve", "resume", "handoff"];

/** Describe a brief that has nothing left to settle. */
const settled: OpenItems = {
  conflicts: 0,
  questions: 0,
  unreviewedComments: 0,
};

/** Describe a brief with one open item of each sort. */
const unsettled: OpenItems = {
  conflicts: 1,
  questions: 1,
  unreviewedComments: 1,
};

/** Expect the verdicts for one combination of access and content. */
type Row = {
  /** Supply the result of the access check. */
  readonly access: IssueStanding["access"];

  /** Supply the result of the content check. */
  readonly content: IssueStanding["content"];

  /** Expect this verdict for an approval with a settled brief. */
  readonly approval: IssueVerdict;

  /** Expect this verdict for an approval with open items. */
  readonly openApproval: IssueVerdict;

  /** Expect this verdict for resuming and handing off, whatever is open. */
  readonly later: IssueVerdict;
};

/** Build one row of the table. */
function row(
  access: Row["access"],
  content: Row["content"],
  [approval, openApproval, later]: readonly [IssueVerdict, IssueVerdict, IssueVerdict],
): Row {
  return {
    access,
    content,
    approval,
    openApproval,
    later,
  };
}

const rows: Row[] = [
  row("granted", "current", ["allow", "unclear", "allow"]),
  row("granted", "changed", ["changed", "changed", "allow"]),
  row("granted", "unchecked", ["unavailable", "unavailable", "allow"]),
  row("denied", "current", ["denied", "denied", "denied"]),
  row("denied", "changed", ["denied", "denied", "denied"]),
  row("denied", "unchecked", ["denied", "denied", "denied"]),
  row("unknown", "current", ["unavailable", "unavailable", "unavailable"]),
  row("unknown", "changed", ["unavailable", "unavailable", "unavailable"]),
  row("unknown", "unchecked", ["unavailable", "unavailable", "unavailable"]),
];

/** Pair one judged standing with the verdict that the design names. */
type Judgement = {
  /** Name the step. */
  readonly step: IssueStep;

  /** Supply what is known before the step. */
  readonly standing: IssueStanding;

  /** Expect this verdict. */
  readonly verdict: IssueVerdict;

  /** Describe the standing in the title of the test. */
  readonly name: string;
};

/** Build one case of a step from the access, the content and the open items. */
function judgement(
  step: IssueStep,
  { access, content }: Row,
  open: OpenItems,
  verdict: IssueVerdict,
): Judgement {
  const items = open === settled ? "nothing open" : "open items";

  return {
    step,
    standing: {
      access,
      content,
      open,
    },
    verdict,
    name: `${access} access, ${content} content, ${items}`,
  };
}

/** Expand one row into its cases for one step, with and without open items. */
function casesOfStep(step: IssueStep, expected: Row) {
  const approving = step === "approve";

  return [
    judgement(step, expected, settled, approving ? expected.approval : expected.later),
    judgement(step, expected, unsettled, approving ? expected.openApproval : expected.later),
  ];
}

/** Expand the table over all steps. */
function allCases() {
  /** Expand every row for one step. */
  function casesFor(step: IssueStep) {
    /** Expand one row. */
    function casesOfRow(expected: Row) {
      return casesOfStep(step, expected);
    }

    return rows.flatMap(casesOfRow);
  }

  return steps.flatMap(casesFor);
}

/** Require the named verdict. */
function expectVerdict(observed: IssueVerdict, expected: IssueVerdict) {
  expect(observed).toBe(expected);
}

it.each(allCases())(
  "judge $step with $name as $verdict",
  /** Access is judged first, then the content, then the open items. */
  function judgeInOrder({ step, standing, verdict }) {
    expectVerdict(judgeIssueStep(step, standing), verdict);
  },
);

/** Describe a standing whose access and content permit an approval. */
function readyStanding(open: OpenItems): IssueStanding {
  return {
    access: "granted",
    content: "current",
    open,
  };
}

it.each<[string, keyof OpenItems]>([
  ["one conflict", "conflicts"],
  ["one question", "questions"],
  ["one unreviewed comment", "unreviewedComments"],
])(
  "block an approval with %s",
  /** The same standing without the item is allowed, so the item alone blocks it. */
  function blockOpenItem(_name, item) {
    expectVerdict(judgeIssueStep("approve", readyStanding(settled)), "allow");

    const open = {
      ...settled,
      [item]: 1,
    };

    expectVerdict(judgeIssueStep("approve", readyStanding(open)), "unclear");
  },
);
