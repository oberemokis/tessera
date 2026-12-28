import { Result, Schema as S } from "effect";
import { expect, it } from "vitest";
import {
  decideRestriction,
  Restriction,
  restrictionDifferences,
  restrictionDigest,
  type Control,
  type ControlEvidence,
  type Gate,
} from "./restrictions.ts";

/** List every control in the order in which the decision judges them. */
const controls: readonly Control[] = [
  "agent",
  "model",
  "tools",
  "children",
  "shell",
  "plugins",
  "mcp",
  "skills",
  "instructions",
  "hooks",
  "grants",
  "warming",
  "compaction",
];

const stage = "STAGE-build";

const sourceDigest = "a".repeat(64);

/** Restrict the build stage. Every control that is not listed is mandatory. */
function restrictionOf(optional: readonly Control[] = []): Restriction {
  return {
    stage,
    optional,
  };
}

/** Report one control as allowed by the running service. */
function allowed(control: Control): ControlEvidence {
  return {
    control,
    verdict: "allow",
    source: "service",
    rule: "Matched",
  };
}

/** Report every control as allowed. */
function allAllowed() {
  return controls.map(allowed);
}

/** Report one control as not allowed, with a digest that a finding must drop. */
function refused(
  control: Control,
  verdict:
    /** The source forbids the control. */
    | "deny"
    /** The source cannot prove the control. */
    | "unknown",
  source: ControlEvidence["source"] = "service",
): ControlEvidence {
  return {
    control,
    verdict,
    source,
    rule: verdict === "deny" ? "Differs" : "Unprovable",
    digest: sourceDigest,
  };
}

/** Replace the evidence of one control and keep the other controls allowed. */
function replaced(control: Control, ...items: readonly ControlEvidence[]) {
  /** Put the supplied items where the chosen control was. */
  function substitute(item: ControlEvidence) {
    return item.control === control ? items : [item];
  }

  return allAllowed().flatMap(substitute);
}

/** Mark one item of evidence as one that an optional control does not excuse. */
function markedMandatory(item: ControlEvidence): ControlEvidence {
  return {
    ...item,
    mandatory: true,
  };
}

/** Describe the finding that the decision reports for one item of evidence. */
function finding(item: ControlEvidence) {
  return {
    stage,
    control: item.control,
    verdict: item.verdict,
    source: item.source,
    rule: item.rule,
  };
}

/** Describe the finding for a control that nothing observed. */
function unobserved(control: Control) {
  return {
    stage,
    control,
    verdict: "unknown",
    source: "service",
    rule: "Missing",
  };
}

/** Describe an admitted decision with the given gaps and isolated settings. */
function admittedDecision(
  restriction: Restriction,
  gaps: readonly object[] = [],
  isolated: readonly object[] = [],
) {
  return {
    admitted: true,
    digest: restrictionDigest(restriction),
    gaps,
    isolated,
  };
}

/** Describe a refused decision, which lists its blockers only. */
function blockedDecision(blockers: readonly object[]) {
  return {
    admitted: false,
    blockers,
  };
}

/** The decision has exactly these fields and findings, in this order. */
function expectDecision(observed: ReturnType<typeof decideRestriction>, expected: object) {
  expect(observed).toStrictEqual(expected);
}

it.each<Gate>(["activation", "submission", "resume", "attempt"])(
  "admit the %s gate when every control is allowed",
  /** Allowed evidence for each control leaves no gap and no isolated setting. */
  function admitMatchingStage(gate) {
    const restriction = restrictionOf();

    const decision = decideRestriction(restriction, allAllowed(), gate);

    expectDecision(decision, admittedDecision(restriction));
  },
);

/** Choose one control and a verdict that does not allow it. */
type RefusalCase = {
  /** Name the refused control. */
  readonly control: Control;
  /** Supply the verdict that does not allow the control. */
  readonly verdict:
    /** The service forbids the control. */
    | "deny"
    /** The service cannot prove the control. */
    | "unknown";
};

/** Pair one control with each verdict that does not allow it. */
function verdictsFor(control: Control): RefusalCase[] {
  return [
    {
      control,
      verdict: "deny",
    },
    {
      control,
      verdict: "unknown",
    },
  ];
}

/** Cover every control with both refusing verdicts. */
function refusalCases() {
  return controls.flatMap(verdictsFor);
}

it.each(refusalCases())(
  "block $control on $verdict unless the control is optional",
  /** The same evidence blocks a mandatory control and only records a gap for an optional one. */
  function separateBlockersFromGaps({ control, verdict }) {
    const evidence = replaced(control, refused(control, verdict));

    const tolerant = restrictionOf([control]);

    const mandatory = decideRestriction(restrictionOf(), evidence, "submission");

    const optional = decideRestriction(tolerant, evidence, "submission");

    const expected = finding(refused(control, verdict));

    expectDecision(mandatory, blockedDecision([expected]));

    expectDecision(optional, admittedDecision(tolerant, [expected]));
  },
);

it.each(verdictsFor("mcp"))(
  "block a mandatory item although its control is optional, $verdict",
  /** The mark overrides the tolerance of the control, and the finding does not repeat it. */
  function blockMandatoryItem({ control, verdict }) {
    const tolerant = restrictionOf(controls);

    const unmarked = refused(control, verdict);

    const marked = markedMandatory(unmarked);

    const refusal = decideRestriction(tolerant, replaced(control, marked), "submission");

    const admission = decideRestriction(tolerant, replaced(control, unmarked), "submission");

    expectDecision(refusal, blockedDecision([finding(marked)]));

    expectDecision(admission, admittedDecision(tolerant, [finding(unmarked)]));
  },
);

it(
  "block nothing for a mandatory item that the service does not load",
  /** The mark changes only what a failed item does. An isolated setting stays reported. */
  function ignoreMarkOnIsolatedItem() {
    const tolerant = restrictionOf(controls);

    const isolated = markedMandatory({
      control: "mcp",
      verdict: "allow",
      source: "personal",
      rule: "Isolated",
    });

    const loaded = markedMandatory(refused("mcp", "deny", "personal"));

    const admission = decideRestriction(tolerant, replaced("mcp", isolated), "submission");

    const refusal = decideRestriction(tolerant, replaced("mcp", loaded), "submission");

    expectDecision(admission, admittedDecision(tolerant, [], [finding(isolated)]));

    expectDecision(refusal, blockedDecision([finding(loaded)]));
  },
);

it(
  "block a mandatory control that has no observation",
  /** Silence about a control counts as an unknown verdict of the service. */
  function treatSilenceAsUnknown() {
    const incomplete = replaced("grants");

    const tolerant = restrictionOf(["grants"]);

    const mandatory = decideRestriction(restrictionOf(), incomplete, "submission");

    const optional = decideRestriction(tolerant, incomplete, "submission");

    const complete = decideRestriction(restrictionOf(), allAllowed(), "submission");

    const silent = decideRestriction(restrictionOf(), [], "submission");

    expectDecision(mandatory, blockedDecision([unobserved("grants")]));

    expectDecision(optional, admittedDecision(tolerant, [unobserved("grants")]));

    expectDecision(complete, admittedDecision(restrictionOf()));

    expectDecision(silent, blockedDecision(controls.map(unobserved)));
  },
);

it.each<{
  /** Name the arrival order in the case title. */
  readonly order: string;
  /** Supply the source of the first conflicting item. */
  readonly first: ControlEvidence["source"];
  /** Supply the source of the second conflicting item. */
  readonly second: ControlEvidence["source"];
}>([
  {
    order: "ancestor first",
    first: "ancestor",
    second: "worktree",
  },
  {
    order: "worktree first",
    first: "worktree",
    second: "ancestor",
  },
])(
  "name both conflicting sources of one control, $order",
  /** The control list orders the findings, and one control keeps its given order. */
  function nameEveryConflictingSource({ first, second }) {
    const restriction = restrictionOf(["compaction"]);

    const tolerated = refused("compaction", "deny");

    /** The item belongs to a control that this case leaves allowed. */
    function isUntouched({ control }: ControlEvidence) {
      return !["instructions", "hooks", "compaction"].includes(control);
    }

    /** Keep the allowed evidence of every other control. */
    function untouchedEvidence() {
      return allAllowed().filter(isUntouched);
    }

    const untouched = untouchedEvidence();

    // The later control arrives first, and an allow stands between the two conflicts.
    const conflicting = [
      tolerated,
      refused("hooks", "deny"),
      refused("instructions", "deny", first),
      allowed("instructions"),
      refused("instructions", "unknown", second),
      ...untouched,
    ];

    const agreeing = [
      tolerated,
      allowed("hooks"),
      allowed("instructions"),
      allowed("instructions"),
      ...untouched,
    ];

    const refusal = decideRestriction(restriction, conflicting, "submission");

    const admission = decideRestriction(restriction, agreeing, "submission");

    expectDecision(
      refusal,
      blockedDecision([
        finding(refused("instructions", "deny", first)),
        finding(refused("instructions", "unknown", second)),
        finding(refused("hooks", "deny")),
      ]),
    );

    expectDecision(admission, admittedDecision(restriction, [finding(tolerated)]));
  },
);

it.each<Control>(["plugins", "mcp", "hooks", "warming"])(
  "block %s already at activation",
  /** A setting that can act at startup is judged before the service activates it. */
  function judgeStartupControl(control) {
    const evidence = replaced(control, refused(control, "deny"));

    const refusal = decideRestriction(restrictionOf(), evidence, "activation");

    const admission = decideRestriction(restrictionOf(), allAllowed(), "activation");

    expectDecision(refusal, blockedDecision([finding(refused(control, "deny"))]));

    expectDecision(admission, admittedDecision(restrictionOf()));
  },
);

it.each<Gate>(["submission", "resume", "attempt"])(
  "leave a denied tools control to the %s gate, not to activation",
  /** Activation ignores controls that cannot act before work is submitted. */
  function judgeToolsAfterActivation(gate) {
    const evidence = replaced("tools", refused("tools", "deny"));

    const activation = decideRestriction(restrictionOf(), evidence, "activation");

    const later = decideRestriction(restrictionOf(), evidence, gate);

    expectDecision(activation, admittedDecision(restrictionOf()));

    expectDecision(later, blockedDecision([finding(refused("tools", "deny"))]));
  },
);

it(
  "require only the four startup controls at activation",
  /** Activation needs evidence for startup controls and for nothing else. */
  function requireStartupEvidence() {
    const startup: readonly Control[] = ["plugins", "mcp", "hooks", "warming"];

    /** Report only the startup controls as allowed. */
    function startupEvidence() {
      return startup.map(allowed);
    }

    const silent = decideRestriction(restrictionOf(), [], "activation");

    const observed = decideRestriction(restrictionOf(), startupEvidence(), "activation");

    expectDecision(silent, blockedDecision(startup.map(unobserved)));

    expectDecision(observed, admittedDecision(restrictionOf()));
  },
);

it.each<ControlEvidence["source"]>(["personal", "ancestor", "worktree"])(
  "admit and report a %s setting that the service does not load",
  /** An isolated setting is listed without its digest. A loaded one blocks. */
  function reportIsolatedSetting(source) {
    const isolated: ControlEvidence = {
      control: "mcp",
      verdict: "allow",
      source,
      rule: "Isolated",
      digest: sourceDigest,
    };

    const loaded = refused("mcp", "deny", source);

    const admission = decideRestriction(restrictionOf(), replaced("mcp", isolated), "submission");

    const refusal = decideRestriction(restrictionOf(), replaced("mcp", loaded), "submission");

    expectDecision(admission, admittedDecision(restrictionOf(), [], [finding(isolated)]));

    expectDecision(refusal, blockedDecision([finding(loaded)]));
  },
);

/** The digest is lowercase SHA-256 hex. */
function expectSha256(observed: string) {
  expect(observed).toMatch(/^[0-9a-f]{64}$/u);
}

/** Both restrictions have the same digest. */
function expectSameDigest(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** No two restrictions share a digest. */
function expectDistinctDigests(observed: readonly string[]) {
  expect(new Set(observed).size).toBe(observed.length);
}

it(
  "digest the stage and the optional set, whatever the order of the set",
  /** Only a different stage or a different set changes the digest. */
  function digestRestriction() {
    const digest = restrictionDigest(restrictionOf(["shell", "mcp"]));

    const reordered = restrictionDigest(restrictionOf(["mcp", "shell"]));

    const otherStage = restrictionDigest({
      stage: "STAGE-review",
      optional: ["shell", "mcp"],
    });

    const smallerSet = restrictionDigest(restrictionOf(["shell"]));

    const emptySet = restrictionDigest(restrictionOf());

    expectSha256(digest);

    expectSameDigest(reordered, digest);

    expectDistinctDigests([digest, otherStage, smallerSet, emptySet]);
  },
);

/** The comparison lists exactly these differences. Their order is not fixed. */
function expectDifferences(
  observed: ReturnType<typeof restrictionDifferences>,
  expected: readonly object[],
) {
  expect(observed).toHaveLength(expected.length);

  expect(observed).toEqual(expect.arrayContaining([...expected]));
}

it.each<{
  /** Name the difference in the case title. */
  readonly difference: string;
  /** Supply the restriction of the adapter. It is absent when the adapter reports none. */
  readonly offered?: Restriction;
  /** List every difference that the comparison reports. */
  readonly expected: readonly object[];
}>([
  {
    difference: "no restriction",
    expected: [
      {
        field: "absent",
      },
    ],
  },
  {
    difference: "another stage",
    offered: {
      stage: "STAGE-review",
      optional: ["mcp", "shell"],
    },
    expected: [
      {
        field: "stage",
      },
    ],
  },
  {
    difference: "one control fewer",
    offered: restrictionOf(["mcp"]),
    expected: [
      {
        field: "optional",
        control: "shell",
        only: "stage",
      },
    ],
  },
  {
    difference: "one control more",
    offered: restrictionOf(["mcp", "shell", "hooks"]),
    expected: [
      {
        field: "optional",
        control: "hooks",
        only: "adapter",
      },
    ],
  },
  {
    difference: "one control exchanged",
    offered: restrictionOf(["mcp", "hooks"]),
    expected: [
      {
        field: "optional",
        control: "shell",
        only: "stage",
      },
      {
        field: "optional",
        control: "hooks",
        only: "adapter",
      },
    ],
  },
])(
  "name the difference of an adapter with $difference",
  /** An equal restriction in another order gives no difference beside each refusal. */
  function compareRestrictions({ offered, expected }) {
    const required = restrictionOf(["mcp", "shell"]);

    const different = restrictionDifferences(required, offered);

    const equal = restrictionDifferences(required, restrictionOf(["shell", "mcp"]));

    expectDifferences(different, expected);

    expectDifferences(equal, []);
  },
);

/** Report whether the strict decoder accepts a restriction. */
function accepts(value: unknown) {
  const decoded = S.decodeUnknownResult(Restriction, {
    onExcessProperty: "error",
  })(value);

  return Result.isSuccess(decoded);
}

/** The schema accepts or refuses the value as the contract requires. */
function expectAcceptance(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each([
  {
    input: "an unknown control",
    value: {
      stage,
      optional: ["network"],
    },
  },
  {
    input: "a repeated optional control",
    value: {
      stage,
      optional: ["mcp", "mcp"],
    },
  },
  {
    input: "an extra field",
    value: {
      stage,
      optional: [],
      mandatory: [],
    },
  },
  {
    input: "an empty stage",
    value: {
      stage: "",
      optional: [],
    },
  },
  {
    input: "a stage with a space",
    value: {
      stage: "STAGE build",
      optional: [],
    },
  },
  {
    input: "a stage with a letter outside ASCII",
    value: {
      stage: "étape",
      optional: [],
    },
  },
  {
    input: "a stage of 129 characters",
    value: {
      stage: "a".repeat(129),
      optional: [],
    },
  },
])(
  "refuse a restriction with $input",
  /** The longest valid stage with two distinct controls passes beside each refusal. */
  function refuseInvalidRestriction({ value }) {
    const valid = {
      stage: `STAGE.build_1-${"a".repeat(114)}`,
      optional: ["mcp", "shell"],
    };

    expectAcceptance(accepts(value), false);

    expectAcceptance(accepts(valid), true);
  },
);
